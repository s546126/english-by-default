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
const { MAX_LLM_TIMEOUT_MS, DEFAULTS } = require("./config");

const DEFAULT_JUDGE_TIMEOUT_MS = DEFAULTS.judge.timeoutMs;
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

// ANE 版 Laya(laya-coreml 的 -ane bundle)一次只读 96 个 token,问题 + 原文 + 重写
// 一起算;问题越长,留给原文和重写的越少。compact 只留最核心的判断。
const COMPACT_QUESTIONS = {
  equivalent: { type: "noul", instructions: "english_rewrite asks for the same thing as original." },
  natural: { type: "noul", instructions: "english_rewrite is natural English." }
};

function questionsFor(judgeCfg) {
  return judgeCfg.questions === "compact" ? COMPACT_QUESTIONS : QUESTIONS;
}

// 快速判官的预设:ebd judge systemone --preset <名字>
const JUDGE_PRESETS = {
  jev: { baseUrl: "https://api.typesafe.ai", model: "jev-latest", questions: "full", timeoutMs: 3000,
    note: "TypeSafe Jev 云端(原文和重写会发给 TypeSafe),key 读 TYPESAFE_API_KEY;几百毫秒" },
  ollaya: { baseUrl: "http://127.0.0.1:11435", model: "laya:multilingual", questions: "full", timeoutMs: 1500,
    note: "本机 Ollaya(Ollama 式的决策模型服务)" },
  "laya-coreml": { baseUrl: "http://127.0.0.1:8000", model: "multilingual", questions: "full", timeoutMs: 1500,
    note: "Apple Silicon 本机 laya-coreml-serve(Core ML,CPU+GPU,1024 token)" },
  "laya-coreml-ane": { baseUrl: "http://127.0.0.1:8000", model: "ane", questions: "compact", timeoutMs: 1000,
    note: "Apple Neural Engine 版(约 5 ms/次,96 token 上限):启动服务时注册 LAYA_EXTRA_MODELS='{\"ane\":\"aac6fef/laya-multilingual-coreml-ane\"}';超长被截断的那轮自动改用 LLM 判" }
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

// 服务端截断了输入时(laya-coreml 在 usage 里报 state_tokens_dropped / truncated),
// 判定只看到了半句话。返回被丢掉的 token 数(不知道多少就是 1),没截断是 0。
function truncationOf(json) {
  const u = json && json.usage;
  if (!u || typeof u !== "object") return 0;
  const dropped = Number.isInteger(u.state_tokens_dropped) && u.state_tokens_dropped > 0 ? u.state_tokens_dropped : 0;
  const flag = u.truncated === true || (Number.isInteger(u.truncated) && u.truncated > 0);
  return dropped || (flag ? 1 : 0);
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
    { model: j.model || DEFAULT_MODEL, state: { original, english_rewrite: attempt }, questions: questionsFor(j) },
    judgeTimeoutMs(cfg)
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
    truncated: truncationOf(json),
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

// 决策模型是一次很快的打分调用;配置里写多大都按这个上限算
const MAX_JUDGE_TIMEOUT_MS = 10000;

function judgeTimeoutMs(cfg) {
  const n = Number(cfg.judge && cfg.judge.timeoutMs);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_JUDGE_TIMEOUT_MS) : DEFAULT_JUDGE_TIMEOUT_MS;
}

// 开了决策模型时,一轮判定最坏是"决策模型超时 + 一次 LLM"(回退判定,或第二阶段生成)。
// 两者加起来要留在 hook 的时间预算(MAX_LLM_TIMEOUT_MS)里,否则 hook 先被 Claude Code
// 杀掉,fail-open 分支跑不到。只在这一次调用里收紧,不改用户的配置。
function withinHookBudget(cfg) {
  const room = MAX_LLM_TIMEOUT_MS - judgeTimeoutMs(cfg);
  if (!(cfg.llm && cfg.llm.timeoutMs > room)) return cfg;
  return { ...cfg, llm: { ...cfg.llm, timeoutMs: room } };
}

// 返回形状与 judgeEquivalence 一致:{ equivalent, score, hint, natural, naturalScore, naturalHint },
// 另带 via(llm / systemone / llm-fallback)和 stage2(是否调用了第二阶段生成)。
// llm 判定失败时照常抛错,由调用方 fail-open。
function judgeRewrite(cfg, original, attempt) {
  const j = cfg.judge || {};
  if (j.provider === "systemone") cfg = withinHookBudget(cfg);
  if (j.provider !== "systemone") {
    // LLM 判官一次调用就同时给分数和文字;两阶段的"过线就不出建议"在这里做
    return { ...applyNaturalThreshold(cfg, judgeEquivalence(cfg, original, attempt)), via: "llm", stage2: false };
  }

  // 第一阶段:决策模型只打分
  let verdict;
  let fallback = null;
  try {
    verdict = applyNaturalThreshold(cfg, systemoneVerdict(cfg, original, attempt));
    // 输入被截断:决策模型只看到了一部分,这轮不信它(judge.onTruncate = "keep" 可以关掉)
    if (verdict.truncated > 0 && j.onTruncate !== "keep") fallback = "truncated";
  } catch (_) {
    fallback = "error";
  }
  if (fallback) {
    // 决策模型挂了/超时/没 key/截断:回退 llm 判定,和没开 systemone 时行为一致
    return { ...applyNaturalThreshold(cfg, judgeEquivalence(cfg, original, attempt)), via: "llm-fallback", fallback, stage2: false };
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

module.exports = { judgeRewrite, judgeTimeoutMs, withinHookBudget, MAX_JUDGE_TIMEOUT_MS, truncationOf, questionsFor, QUESTIONS_COMPACT: COMPACT_QUESTIONS, JUDGE_PRESETS, refine, applyNaturalThreshold, naturalThresholdOf, systemoneVerdict, extractNoul, resolveJudgeKey, QUESTIONS, DEFAULT_BASE_URL, DEFAULT_MODEL };
