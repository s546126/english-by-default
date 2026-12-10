// 语义判官:判断用户的英文重写是否与原文等价。
// provider=llm(默认)走 llm.js 的 judgeEquivalence;provider=systemone 走
// TypeSafe /v1/systemone 协议的决策模型 —— Jev 云端,或本机 Ollaya
// (同一套 wire format,换 baseUrl/model 即可)。决策模型只返回概率、不生成
// 文字,所以"缺了什么"的提示在判不一致时另找 llm 生成;决策模型出错或超时
// 一律回退到 llm 判定,行为和没开 systemone 时一致。
//
// 两阶段:第一阶段只打分(决策模型,毫秒级);第二阶段只在分数没过线时才调
// LLM 生成文字 —— 准确性不够给"缺了什么",地道性不够给更地道的说法。
const { curlPostJSON } = require("./http");
const { callLLM, extractJSON, judgeEquivalence, clampScore, NATURAL_OK_SCORE } = require("./llm");

const DEFAULT_BASE_URL = "https://api.typesafe.ai";
const DEFAULT_MODEL = "jev-latest";

// 问题措辞:instructions 就是决策模型读到的判断标准,尽量对齐 llm 判官的标准
// (意图、范围、关键约束都要一致,语法错误不算)。
const QUESTIONS = {
  equivalent: {
    type: "noul",
    instructions:
      "english_rewrite expresses the same request as original (which may be in another language): " +
      "same intent, same scope, and every key requirement, constraint, number and name in original is kept, " +
      "with nothing important added or reversed. Grammar mistakes in english_rewrite do not matter."
  },
  natural: {
    type: "noul",
    instructions: "english_rewrite reads as natural, idiomatic English that a native speaker would actually write."
  }
};

function resolveJudgeKey(judgeCfg) {
  if (judgeCfg.apiKeyEnv && process.env[judgeCfg.apiKeyEnv]) return process.env[judgeCfg.apiKeyEnv];
  if (judgeCfg.apiKey) return judgeCfg.apiKey;
  return process.env.TYPESAFE_API_KEY || null;
}

// 纯函数,方便单测:从 /v1/systemone 响应里取出 noul 概率
function extractNoul(json, id) {
  const a = json && json.answers && json.answers[id];
  if (!a || typeof a.noul !== "number" || !Number.isFinite(a.noul)) {
    throw new Error(`unexpected systemone response for "${id}": ` + JSON.stringify(json).slice(0, 300));
  }
  return a.noul;
}

function systemoneVerdict(cfg, original, attempt) {
  const j = cfg.judge;
  const baseUrl = (j.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const key = resolveJudgeKey(j);
  // 本机 Ollaya 默认不校验 key;没配 key 时不带 Authorization,远端会 401 → 回退 llm
  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  const json = curlPostJSON(
    `${baseUrl}/v1/systemone`,
    headers,
    { model: j.model || DEFAULT_MODEL, state: { original, english_rewrite: attempt }, questions: QUESTIONS },
    j.timeoutMs
  );
  const p = extractNoul(json, "equivalent");
  let natural = null;
  let naturalScore = null;
  try {
    const pn = extractNoul(json, "natural");
    natural = pn >= 0.5;
    naturalScore = Math.round(pn * 100);
  } catch (_) { /* 地道度缺失不影响主判定 */ }
  return {
    via: "systemone",
    model: json.model || j.model || DEFAULT_MODEL,
    equivalent: p >= j.threshold,
    score: Math.round(p * 100),
    hint: "",
    natural,
    naturalScore,
    naturalHint: null
  };
}

// 第二阶段:只在第一阶段的分数没过线时才调 LLM 生成文字。一次调用同时补齐
// 需要的部分 —— 准确性没过 → "缺了什么"的提示;地道性没过 → 更地道的说法。
function refine(cfg, original, attempt, need) {
  const asks = [];
  if (need.hint) asks.push('"hint": "a short hint, in the language of A, about what is missing or wrong, written to the student in the language of A (call B \"你的重写\" in Chinese, or the same phrase in the language of A; never write the letters A or B) — do NOT give the full translation"');
  if (need.natural) asks.push('"naturalHint": "a more natural, idiomatic English phrasing of B that keeps its meaning"');
  if (asks.length === 0) return {};
  const prompt =
    "You are a language coach. A student tried to rewrite text A in English as B" +
    (need.hint ? ", but B does not mean the same as A" : "") + ".\n" +
    "A (original):\n" + original + "\n\n" +
    "B (student's English rewrite):\n" + attempt + "\n\n" +
    "Reply with ONLY a JSON object: {" + asks.join(", ") + "}";
  const v = extractJSON(callLLM(cfg, prompt, "refine"));
  return {
    hint: typeof v.hint === "string" ? v.hint : undefined,
    naturalHint: typeof v.naturalHint === "string" && v.naturalHint.trim() ? v.naturalHint.trim() : undefined
  };
}

function naturalThresholdOf(cfg) {
  const n = Number(cfg.judge && cfg.judge.naturalThreshold);
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : NATURAL_OK_SCORE;
}

// 有地道性分数时,以 naturalThreshold 为准重算 natural;过线就不再给改写建议。
function applyNaturalThreshold(cfg, verdict) {
  const nt = naturalThresholdOf(cfg);
  const ns = clampScore(verdict.naturalScore);
  if (ns === null) return verdict;
  const natural = ns >= nt;
  return { ...verdict, naturalScore: ns, natural, naturalHint: natural ? null : verdict.naturalHint || null };
}

// 返回形状与 judgeEquivalence 一致:{ equivalent, score, hint, natural, naturalScore, naturalHint },
// 另带 via(llm / systemone / llm-fallback)和 stage2(是否调用了第二阶段生成)。
// llm 判定失败时照常抛错,由调用方 fail-open。
function judgeRewrite(cfg, original, attempt) {
  const j = cfg.judge || {};
  if (j.provider !== "systemone") {
    // LLM 判官一次调用就同时给分数和文字;两阶段的"过线就不出建议"在这里做
    return { ...applyNaturalThreshold(cfg, judgeEquivalence(cfg, original, attempt)), via: "llm", stage2: false };
  }

  // 第一阶段:决策模型只打分
  let verdict;
  try {
    verdict = applyNaturalThreshold(cfg, systemoneVerdict(cfg, original, attempt));
  } catch (_) {
    // 决策模型挂了/超时/没 key:回退 llm 判定,和没开 systemone 时行为一致
    return { ...applyNaturalThreshold(cfg, judgeEquivalence(cfg, original, attempt)), via: "llm-fallback", stage2: false };
  }
  // 第二阶段:没过线的才生成
  const need = {
    hint: !verdict.equivalent && j.hintFromLLM !== false,
    natural: verdict.natural === false && j.naturalFromLLM !== false
  };
  verdict.stage2 = false;
  if (need.hint || need.natural) {
    try {
      const r = refine(cfg, original, attempt, need);
      verdict.stage2 = true;
      if (r.hint !== undefined) verdict.hint = r.hint;
      if (r.naturalHint !== undefined) verdict.naturalHint = r.naturalHint;
    } catch (_) { /* 没有文字就用通用提示,不影响判定 */ }
  }
  return verdict;
}

module.exports = { judgeRewrite, refine, applyNaturalThreshold, naturalThresholdOf, systemoneVerdict, extractNoul, resolveJudgeKey, QUESTIONS, DEFAULT_BASE_URL, DEFAULT_MODEL };
