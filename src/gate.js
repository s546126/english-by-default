// 核心闸门:hook 和 CLI 包装器共用的决策逻辑
const { isNonEnglish, hasStopword, isGiveup, isCancel, detectLanguage } = require("./detect");
const { translate, roundScores } = require("./llm");
const { judgeRewrite } = require("./judge");
const { appendTurn } = require("./turns");
const { enqueue } = require("./queue");
const { getPending, setPending, clearPending } = require("./state");
const { t } = require("./i18n");

// 两个分数的展示:未判(null)显示成 "-"
function scoresText(lang, scores) {
  const f = (x) => (x === null || x === undefined ? "-" : x);
  return t(lang, "scores", { accuracy: f(scores.accuracy), natural: f(scores.naturalScore) });
}

// verdict 来自 LLM 输出的裸 JSON.parse,没有 schema 校验:如果 equivalent
// 被判定模型序列化成字符串 "false" 而不是布尔值 false,JS 里非空字符串是
// truthy,用 || 直接短路会把 passed 误判成通过。这里严格要求 === true。
// systemone 判官的 equivalent 已经按 judge.threshold 算好,是唯一依据;
// 它的 score 只是概率×100 用来展示,不能再拿 judgeThreshold 二次放行。
function judgePassed(cfg, verdict) {
  if (verdict.via === "systemone") return verdict.equivalent === true;
  return verdict.equivalent === true || (Number(verdict.score) || 0) >= cfg.judgeThreshold;
}

// 斜杠命令(/help、/clear、/plugin:cmd ...)和 ! 开头的 shell 透传不是自然语言
// 重写。要求 "/" 后紧跟命令名并以空白/结尾收尾,所以 "/usr/local ..." 这种
// 以路径开头的英文重写不会被误当成命令绕过语义判定。
const SLASH_COMMAND_RE = /^\/[a-z][\w:-]*(\s|$)/i;
function isCommandPassthrough(text) {
  return SLASH_COMMAND_RE.test(text) || text.startsWith("!");
}

// 返回 { action: "allow"|"block", reason?, additionalContext?, systemMessage? }
function decide(cfg, sessionId, prompt, source) {
  if (process.env.EBD_INTERNAL) return { action: "allow" };
  const text = (prompt || "").trim();
  if (!text) return { action: "allow" };

  // 先查 pending 再判断 '/'/'!' 快速放行:否则一句正在回复阻断的英文重写
  // 只要碰巧以 '/' 或 '!' 开头(比如提到路径 "/usr/local ..."),就会绕过
  // isGiveup/isNonEnglish/judgeEquivalence,而且这个会话的 pending 记录
  // 还留在磁盘上没清掉,会在下一条无关的新 prompt 上诡异地重新拦截。
  // pending 态下只有真正的斜杠命令/! 透传才直通(见 handlePending 开头)。
  const pending = getPending(sessionId);

  if (pending) {
    // 被拦之后切到 warn/log(比如 /english-by-default log):新模式从这一条起就要
    // 生效,不能再按旧的拦截要求重写。命令、cancel、giveup 仍按原来的方式处理。
    if (cfg.mode === "block" || isCommandPassthrough(text) ||
        isCancel(text, cfg.cancelWords) || isGiveup(text, cfg.giveupWords)) {
      return handlePending(cfg, sessionId, text, pending, source);
    }
    clearPending(sessionId);
  }

  if (text.startsWith("/") || text.startsWith("!")) return { action: "allow" };

  if (!isNonEnglish(text)) return { action: "allow" };

  // 只对原始非英文文本判定一次语言,后续 pending 相关分支复用缓存的结果,
  // 不用每个 hook 进程(新 session 重入)都重新跑一遍脚本区间扫描。
  const lang = detectLanguage(text);

  // 紧急词:跳过阻断,直接放行并记录
  if (hasStopword(text, cfg.stopwords)) {
    enqueue(cfg, { original: text, english: null, mode: "stopword", skipped: true, source });
    return {
      action: "allow",
      systemMessage: t(lang, "stopwordBypass")
    };
  }

  if (cfg.mode === "block") {
    setPending(sessionId, text, lang);
    return {
      action: "block",
      reason: t(lang, "blockHeader") + "\n" + t(lang, "rewritePrompt") + "\n" + t(lang, "giveupHint")
    };
  }

  // log:只记录不翻译、不注入上下文 —— 用户原文原样送给模型,不平白多一次
  // 阻塞输入的 LLM 调用;英文在 review/quiz 时由 ensureEnglish 懒翻译补上。
  if (cfg.mode === "log") {
    enqueue(cfg, { original: text, english: null, mode: "log", source });
    return { action: "allow" };
  }

  // warn:翻译后放行,英文版仅作参考上下文;用户原文仍是权威,机器译文
  // 可能有误,不能让它覆盖用户本意。
  // 这里的英文是机器翻译,不是用户自己写的,不做地道度判定(给模型自己的
  // 译文打"地道分"没有学习价值,还白白多一次阻塞用户输入的 LLM 调用)。
  let english = null;
  try {
    english = translate(cfg, text);
  } catch (_) { /* 翻译失败不挡路 */ }
  enqueue(cfg, { original: text, english, mode: cfg.mode, source });

  const ctx = english
    ? "english-by-default: English translation of the user's message " +
      "(for reference only; the user's original prompt is authoritative):\n" + english
    : null;

  return {
    action: "allow",
    additionalContext: ctx,
    systemMessage: t(lang, "warnPrefix", { english: english || t(lang, "translationFailedShort") })
  };
}

function handlePending(cfg, sessionId, text, pending, source) {
  // pending.lang 是原文第一次被拦截时缓存的语言判定结果(见 decide()),
  // 这里各分支都复用它,不重新跑 detectLanguage。
  const lang = pending.lang || null;

  // 斜杠命令 / ! 透传:直接放行,pending 原样保留(用户执行完 /help 之类
  // 还要回来继续重写),也不入队。
  if (isCommandPassthrough(text)) return { action: "allow" };

  // 取消:丢弃被拦的原文,不翻译、不入队,提示用户发新请求。这一轮仍然
  // block —— "cancel" 本身不是要发给模型的内容。
  if (isCancel(text, cfg.cancelWords)) {
    clearPending(sessionId);
    return { action: "block", reason: t(lang, "cancelled") };
  }

  // 紧急词:跟非 pending 路径一致 —— 跳过拦截直接放行并按 stopword 记录,
  // 同时清掉 pending,不然下一条无关 prompt 又会被旧原文拦住。记录的是
  // 非英文的那句(这条紧急输入本身是非英文就记它,否则记被放下的原文),
  // 避免把一句英文当成"待翻译原文"塞进复习队列。
  if (hasStopword(text, cfg.stopwords)) {
    clearPending(sessionId);
    const original = isNonEnglish(text) ? text : pending.original;
    enqueue(cfg, { original, english: null, mode: "stopword", skipped: true, source });
    return { action: "allow", systemMessage: t(detectLanguage(text) || lang, "stopwordBypass") };
  }

  // 放弃:给出英文表达并继续
  if (isGiveup(text, cfg.giveupWords)) {
    let english = null;
    try {
      english = translate(cfg, pending.original);
    } catch (_) { /* fail-open */ }
    clearPending(sessionId);
    enqueue(cfg, { original: pending.original, english, mode: "giveup", source, rounds: pending.rounds });
    if (!english) {
      return { action: "allow", systemMessage: t(lang, "giveupTranslateFailed") };
    }
    return {
      action: "allow",
      additionalContext:
        "english-by-default: The user originally wrote (in another language):\n" + pending.original +
        "\nEnglish translation:\n" + english +
        "\nFirst show the user this English translation so they can learn it, then respond to the translated request.",
      systemMessage: t(lang, "giveupResult", { english })
    };
  }

  // 重写仍是非英文:继续拦
  if (isNonEnglish(text)) {
    setPending(sessionId, pending.original, lang);
    return {
      action: "block",
      reason: t(lang, "stillNonEnglish", { original: pending.original }) + "\n" + t(lang, "giveupHint")
    };
  }

  // 英文重写:判断语义是否与原文一致
  let verdict;
  try {
    verdict = judgeRewrite(cfg, pending.original, text);
  } catch (_) {
    // LLM 挂了不挡路;也不再追加地道度判定 —— 服务刚挂过,再调一次大概率
    // 又要白等一个完整超时,才能放行用户。
    clearPending(sessionId);
    enqueue(cfg, { original: pending.original, english: text, mode: "unverified", source, rounds: pending.rounds });
    return { action: "allow", systemMessage: t(lang, "judgeServiceDown") };
  }

  // 每一轮都评两个分:准确性(意思对不对)和地道性(英文像不像母语者写的)
  const scores = roundScores(verdict);
  const round = { text: text.slice(0, 500), accuracy: scores.accuracy, naturalScore: scores.naturalScore, ts: Date.now() };
  const rounds = [...(Array.isArray(pending.rounds) ? pending.rounds : []), round];
  const passed = judgePassed(cfg, verdict);
  appendTurn({ sessionId, original: pending.original, text, passed, ...scores, hint: verdict.hint, via: verdict.via, fallback: verdict.fallback, stage2: verdict.stage2, source });

  if (passed) {
    clearPending(sessionId);
    enqueue(cfg, { original: pending.original, english: text, mode: "rewrite", source, ...scores, rounds });
    // 意思对了但不够地道:顺带给出更地道的说法(这时给出改写不会泄露答案)
    const tip = scores.natural === false && scores.naturalHint ? "\n" + t(lang, "naturalTip", { hint: scores.naturalHint }) : "";
    return {
      action: "allow",
      systemMessage: t(lang, "matchOk", { scores: scoresText(lang, scores) }) + tip
    };
  }

  setPending(sessionId, pending.original, lang, round);
  return {
    action: "block",
    reason: t(lang, "mismatchPrefix", { scores: scoresText(lang, scores), hint: verdict.hint || t(lang, "hintFallback") })
  };
}

module.exports = { decide, judgePassed, isCommandPassthrough, scoresText };
