// LLM 调用:翻译 / 语义一致性判定 / 学习反馈
// 调哪个模型由 providers.js 按用途决定(提供方 + 模型,兼容旧版 llm 配置)。
// 全部保持同步调用(跟 gate.js/hook 的现有同步执行模型一致),HTTP 请求用
// spawnSync 拉起 curl 完成 —— 不是"不能用 fetch",而是这样才不用把
// callLLM 及其所有调用方(gate.js/review.js/bin/ebd.js)都改成 async,
// 属于一次意外从"翻译工具"膨胀成"全异步重构"的范围蔓延,不值得。
const { curlPostJSON } = require("./http");
const { resolveTarget, callConnection, extractChatContent, extractMessagesContent } = require("./providers");

// key 优先级:apiKeyEnv 指定的环境变量 > apiKey 明文配置 > 对应 provider 的
// 标准环境变量名(跟官方 SDK 默认行为一致,方便已经 export 过的用户零配置直接用)。
function resolveApiKey(cfg) {
  const llm = cfg.llm;
  if (llm.apiKeyEnv && process.env[llm.apiKeyEnv]) return process.env[llm.apiKeyEnv];
  if (llm.apiKey) return llm.apiKey;
  if (llm.provider === "openai" && process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  if (llm.provider === "anthropic" && process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  return null;
}

// 按用途找到提供方和模型再调用(见 providers.js)。purpose 省略时等同 default。
function callLLM(cfg, prompt, purpose) {
  const t = resolveTarget(cfg, purpose);
  return callConnection(t.name, t.conn, t.model, prompt, cfg.llm.timeoutMs);
}

// 从输出里抠出第一个 JSON 对象。扫描时识别字符串字面量和转义:hint/feedback
// 里出现的 "}" 或 "{"(比如 "use {} instead")不能参与花括号配平,否则会在
// 字符串中间截断、JSON.parse 抛错,把一次正常的判定当成服务故障。
function extractJSON(text) {
  // 模型偶尔在 JSON 前面先说一句带花括号的话("I'll use {score} as…"):从第一个 "{"
  // 解析不出来就换下一个 "{" 再试。
  let start = text.indexOf("{");
  if (start === -1) throw new Error("no JSON in llm output");
  let lastError = null;
  let empty = null; // 解析出来是 {}:先记着,后面有带字段的对象就用后面的
  for (; start !== -1; start = text.indexOf("{", start + 1)) {
    const end = balancedEnd(text, start);
    if (end === -1) continue;
    try {
      const v = JSON.parse(text.slice(start, end + 1));
      if (Object.keys(v).length) return v;
      if (!empty) empty = v;
    } catch (e) {
      lastError = e;
    }
  }
  if (empty) return empty;
  throw lastError || new Error("unbalanced JSON in llm output");
}

// text[start] 是 "{":返回与它配对的 "}" 的下标,没有就返回 -1
function balancedEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// 复习/费曼打分:score 规整成 0-100 的整数,缺分数就当打分失败(调用方会跳过这一条),
// 不能把字符串或 undefined 存成 lastScore,网页统计会算出 NaN 或拼接字符串。
function withScore(v) {
  const score = clampScore(v.score);
  if (score === null) throw new Error("no score in llm output");
  return { ...v, score };
}

function translate(cfg, text) {
  const prompt =
    "Translate the following text into natural, concise English suitable as a prompt to an AI coding assistant. " +
    "Output ONLY the English translation, nothing else.\n\n" + text;
  return callLLM(cfg, prompt, "translate");
}

// 判断用户的英文重写是否与原文语义一致,顺带判断这段英文是否地道。
// 两件事合并成一次 LLM 调用:hook 是同步阻塞用户输入的,每省一次调用
// 就少等一次 CLI 冷启动 + 模型往返。
function judgeEquivalence(cfg, original, attempt) {
  const prompt =
    "You are a language coach. Compare the MEANING of two texts.\n" +
    "A (original, may be any language):\n" + original + "\n\n" +
    "B (user's English rewrite):\n" + attempt + "\n\n" +
    "Judge whether B expresses the same intent and key details as A. Minor wording differences are fine; " +
    "missing key requirements, wrong scope, or changed intent are not.\n" +
    "Also judge whether B reads as natural, idiomatic English a native speaker would actually write " +
    "(as opposed to awkward, overly literal, or non-native-sounding phrasing).\n" +
    'Reply with ONLY a JSON object: {"equivalent": true|false, "score": 0-100 (how accurately B keeps the meaning of A), ' +
    '"hint": "if not equivalent, a short hint (in the language of A) about what is missing or wrong, written to the student in the language of A (call B \"你的重写\" in Chinese, or the same phrase in the language of A; never write the letters A or B) — do NOT give the full translation", ' +
    '"natural": true|false, "naturalScore": 0-100 (how natural and idiomatic B is as English, independent of meaning), ' +
    '"naturalHint": "if natural=false, a more natural/idiomatic way to phrase B, else empty string"}';
  return extractJSON(callLLM(cfg, prompt, "judge"));
}

// 抽查/复习打分:用户看原文,凭记忆写英文
function gradeRecall(cfg, original, reference, attempt) {
  const prompt =
    "You are an English tutor grading a recall exercise.\n" +
    "Original text:\n" + original + "\n\n" +
    "Reference English:\n" + reference + "\n\n" +
    "Student's attempt:\n" + attempt + "\n\n" +
    'Reply with ONLY a JSON object: {"score": 0-100, "feedback": "one or two short sentences: what was good, what to fix", ' +
    '"better": "a more natural English version if the attempt was flawed, else empty string"}';
  return withScore(extractJSON(callLLM(cfg, prompt, "review")));
}

// 费曼学习法:评估"讲给别人听"的解释
function feynmanFeedback(cfg, original, reference, explanation) {
  const prompt =
    "You are a tutor using the Feynman technique. The student is learning to express this idea in English:\n" +
    "Original:\n" + original + "\n" +
    "English version:\n" + reference + "\n\n" +
    "The student explained it in their own simple English, as if teaching a beginner:\n" + explanation + "\n\n" +
    'Reply with ONLY a JSON object: {"score": 0-100, "gaps": "concepts the student glossed over or got wrong", ' +
    '"simpler": "an even simpler way to say it", "question": "one probing follow-up question to test true understanding"}';
  return withScore(extractJSON(callLLM(cfg, prompt, "review")));
}

// 0-100 的分数:LLM 可能给字符串/小数/越界值,统一规整;不是有限数就是 null("未判")
function clampScore(x) {
  if (x === null || x === undefined || x === "") return null;
  const n = Number(x);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

// 地道性分数达到这个值才算"地道"(只在判官没给布尔 natural 时用来推断)
const NATURAL_OK_SCORE = 70;

// 把判定结果里的地道度字段规整成入队用的 {natural, naturalScore, naturalHint}:
// 字段缺失/类型不对时一律是 null("未判"),不是 false("判过了、不地道")。
function naturalnessOf(verdict) {
  const v = verdict || {};
  const naturalScore = clampScore(v.naturalScore);
  let natural = v.natural === true ? true : (v.natural === false ? false : null);
  if (natural === null && naturalScore !== null) natural = naturalScore >= NATURAL_OK_SCORE;
  return {
    natural,
    naturalScore,
    naturalHint: typeof v.naturalHint === "string" && v.naturalHint ? v.naturalHint : null
  };
}

// 每一轮重写的两个分数:准确性(意思保留得多完整)+ 地道性(英文像不像母语者写的)
function roundScores(verdict) {
  const v = verdict || {};
  return { accuracy: clampScore(v.score), ...naturalnessOf(v) };
}

module.exports = {
  callLLM, curlPostJSON, extractJSON, translate, judgeEquivalence, gradeRecall, feynmanFeedback,
  naturalnessOf, roundScores, clampScore, NATURAL_OK_SCORE,
  resolveApiKey, extractOpenAIContent: extractChatContent, extractAnthropicContent: extractMessagesContent
};
