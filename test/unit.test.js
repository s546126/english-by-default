#!/usr/bin/env node
// 单元测试:覆盖 detect / queue / state / llm(extractJSON) / i18n 的核心逻辑。
// 零依赖,只用 node:test + node:assert。
// 运行: node --test test/unit.test.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

// src/config.js 在 require 时就读 EBD_HOME 决定数据目录(HOME 常量),必须在
// 任何 src 模块被 require 之前设好这个环境变量,否则会一不小心读到/写到
// 真实的 ~/.english-by-default。
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ebd-unit-test-"));
process.env.EBD_HOME = TMP_HOME;

const test = require("node:test");
const assert = require("node:assert/strict");

const detect = require("../src/detect");
const queue = require("../src/queue");
const state = require("../src/state");
const llm = require("../src/llm");
const i18n = require("../src/i18n");
const { HOME } = require("../src/config");

const DAY_MS = 24 * 60 * 60 * 1000;

test("EBD_HOME 接线检查:config.js 读到的 HOME 确实是测试用的临时目录", () => {
  assert.equal(HOME, TMP_HOME);
});

// ---------------------------------------------------------------------------
// src/detect.js
// ---------------------------------------------------------------------------

test("detect.isNonEnglish: 各类非拉丁文字脚本都能命中", () => {
  assert.equal(detect.isNonEnglish("帮我重构这个函数"), true); // CJK 汉字
  assert.equal(detect.isNonEnglish("한국어로 부탁해요"), true); // 谚文
  assert.equal(detect.isNonEnglish("Привет, помоги мне"), true); // 西里尔
  assert.equal(detect.isNonEnglish("مرحبا ساعدني من فضلك"), true); // 阿拉伯
});

test("detect.isNonEnglish: 纯英文不命中", () => {
  assert.equal(detect.isNonEnglish("please refactor this function"), false);
  assert.equal(detect.isNonEnglish(""), false);
  assert.equal(detect.isNonEnglish(null), false);
});

test("detect.isNonEnglish: 带重音符号的欧洲语言文本不应被当成非英文(重音字母是拉丁字母,不在 NON_LATIN_RANGES 里)", () => {
  assert.equal(detect.isNonEnglish("café résumé"), false);
  assert.equal(detect.isNonEnglish("This café's menu has a nice résumé of dishes"), false);
});

test("detect.isNonEnglish: 围栏代码块/行内代码里的非英文不计入判定", () => {
  assert.equal(detect.isNonEnglish("please explain this:\n```\n// 中文注释\nconst x = 1;\n```"), false);
  assert.equal(detect.isNonEnglish("run `echo 你好` and tell me the output"), false);
  // 但围栏之外的中文正文依然要判定为非英文
  assert.equal(detect.isNonEnglish("解释一下这段代码:\n```\nconst x = 1;\n```"), true);
});

test("detect.detectLanguage: 各脚本区间语言判定", () => {
  assert.equal(detect.detectLanguage("帮我重构这个函数"), "zh");
  assert.equal(detect.detectLanguage("こんにちは、手伝ってください"), "ja"); // 含假名 -> 优先判定为 ja
  assert.equal(detect.detectLanguage("한국어로 부탁해요"), "ko");
  assert.equal(detect.detectLanguage("Привет, помоги мне"), "ru");
  assert.equal(detect.detectLanguage("مرحبا ساعدني"), "ar");
  assert.equal(detect.detectLanguage("שלום, תעזור לי"), "he");
  assert.equal(detect.detectLanguage("मुझे मदद चाहिए"), "hi");
  assert.equal(detect.detectLanguage("ช่วยฉันหน่อย"), "th");
});

test("detect.detectLanguage: 拉丁字母语系(含重音符号的欧洲语言)刻意返回 null,这是文档化的已知局限,不是 bug", () => {
  assert.equal(detect.detectLanguage("café résumé"), null);
  assert.equal(detect.detectLanguage("s'il vous plaît"), null);
  assert.equal(detect.detectLanguage("please refactor this function"), null);
  assert.equal(detect.detectLanguage(""), null);
  assert.equal(detect.detectLanguage(null), null);
});

test("detect.hasStopword: 大小写不敏感(词表和文本任一边大小写都不影响匹配)", () => {
  const stopwords = ["urgent", "紧急"];
  assert.equal(detect.hasStopword("This is URGENT, please help", stopwords), true);
  assert.equal(detect.hasStopword("Urgent!!", stopwords), true);
  assert.equal(detect.hasStopword("紧急情况", stopwords), true);
  assert.equal(detect.hasStopword("nothing special here", stopwords), false);

  const mixedCaseStopwords = ["URGENT"];
  assert.equal(detect.hasStopword("this is urgent", mixedCaseStopwords), true);
});

test("detect.isGiveup: 要求整句精确匹配(忽略首尾空白和大小写),不是包含匹配", () => {
  const giveupWords = ["giveup", "give up", "放弃"];
  assert.equal(detect.isGiveup("giveup", giveupWords), true);
  assert.equal(detect.isGiveup("  GiveUp  ", giveupWords), true);
  assert.equal(detect.isGiveup("give up", giveupWords), true);
  assert.equal(detect.isGiveup("放弃", giveupWords), true);
  assert.equal(detect.isGiveup("I giveup on this", giveupWords), false);
});

// ---------------------------------------------------------------------------
// src/queue.js
// ---------------------------------------------------------------------------

test("queue.enqueue: 超过 queueSize 会裁掉最旧的,只保留最近的 N 条", () => {
  queue.saveQueue([]); // 保证从空队列开始,不受其他用例顺序影响
  const cfg = { queueSize: 3 };
  for (let i = 0; i < 5; i++) {
    queue.enqueue(cfg, { original: `item-${i}`, english: `english-${i}`, mode: "rewrite" });
  }
  const entries = queue.loadQueue();
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.map((e) => e.original), ["item-2", "item-3", "item-4"]);
});

test("queue.enqueue: natural/naturalHint 字段round-trip(含未传时落到 null,而不是 undefined/false)", () => {
  queue.saveQueue([]);
  const cfg = { queueSize: 10 };
  queue.enqueue(cfg, { original: "a", english: "a-en", mode: "rewrite", natural: true, naturalHint: "sounds native" });
  queue.enqueue(cfg, { original: "b", english: "b-en", mode: "rewrite", natural: false, naturalHint: "a bit awkward" });
  queue.enqueue(cfg, { original: "c", english: "c-en", mode: "rewrite" }); // 不传 natural/naturalHint

  const entries = queue.loadQueue();
  assert.equal(entries[0].natural, true);
  assert.equal(entries[0].naturalHint, "sounds native");
  assert.equal(entries[1].natural, false);
  assert.equal(entries[1].naturalHint, "a bit awkward");
  assert.equal(entries[2].natural, null);
  assert.equal(entries[2].naturalHint, null);
});

test("queue.scheduleAfterReview: 通过 -> reviews+1,间隔按 INTERVALS 升档,并在数组末尾封顶", () => {
  const r1 = queue.scheduleAfterReview({ reviews: 0 }, true);
  assert.equal(r1.reviews, 1);
  let deltaDays = (r1.nextReview - Date.now()) / DAY_MS;
  assert.ok(Math.abs(deltaDays - queue.INTERVALS[1]) < 0.01); // INTERVALS[min(1,6)] = 2 天

  // reviews 故意超出 INTERVALS 数组长度,间隔应该封顶在最后一档(60 天),不会数组越界
  const rTop = queue.scheduleAfterReview({ reviews: queue.INTERVALS.length + 5 }, true);
  assert.equal(rTop.reviews, queue.INTERVALS.length + 6);
  deltaDays = (rTop.nextReview - Date.now()) / DAY_MS;
  assert.ok(Math.abs(deltaDays - queue.INTERVALS[queue.INTERVALS.length - 1]) < 0.01);
});

test("queue.scheduleAfterReview: 失败 -> reviews-1(不低于 0),固定明天再来", () => {
  const r = queue.scheduleAfterReview({ reviews: 2 }, false);
  assert.equal(r.reviews, 1);
  const deltaDays = (r.nextReview - Date.now()) / DAY_MS;
  assert.ok(Math.abs(deltaDays - 1) < 0.01);

  const rFloor = queue.scheduleAfterReview({ reviews: 0 }, false);
  assert.equal(rFloor.reviews, 0); // 不能降到负数
});

test("queue.dueEntries: 只返回 nextReview 已经到期(<= now)的条目", () => {
  queue.saveQueue([
    { id: "past", nextReview: Date.now() - 1000, original: "past" },
    { id: "future", nextReview: Date.now() + 60 * 60 * 1000, original: "future" }
  ]);
  const due = queue.dueEntries();
  assert.deepEqual(due.map((e) => e.id), ["past"]);
});

// ---------------------------------------------------------------------------
// src/state.js
// ---------------------------------------------------------------------------

test("state: setPending/getPending/clearPending 基本往返", () => {
  state.clearPending("sess-1");
  state.setPending("sess-1", "原文内容", "zh");
  const p = state.getPending("sess-1");
  assert.equal(p.original, "原文内容");
  assert.equal(p.lang, "zh");
  assert.equal(p.attempts, 0);
  state.clearPending("sess-1");
  assert.equal(state.getPending("sess-1"), null);
});

test("state.getPending: 超过 TTL(30 分钟)的记录视为过期,返回 null 且从磁盘清除", () => {
  const statePath = path.join(HOME, "pending.json");
  const oldTs = Date.now() - 31 * 60 * 1000; // 31 分钟前,超过 30 分钟 TTL
  fs.writeFileSync(statePath, JSON.stringify({ "sess-old": { original: "x", lang: null, ts: oldTs, attempts: 0 } }));
  assert.equal(state.getPending("sess-old"), null);
  const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(raw["sess-old"], undefined); // 不是只在内存里判断过期,磁盘上也真的删掉了
});

test("state.setPending: 不传 lang 时沿用上一次缓存的 lang,而不是重置成 null", () => {
  state.clearPending("sess-2");
  state.setPending("sess-2", "第一次", "ja");
  state.setPending("sess-2", "第二次"); // 第三个参数不传
  const p = state.getPending("sess-2");
  assert.equal(p.lang, "ja");
  assert.equal(p.attempts, 1);
  state.clearPending("sess-2");
});

// ---------------------------------------------------------------------------
// src/llm.js — extractJSON
// ---------------------------------------------------------------------------

test("llm.extractJSON: 纯 JSON 文本", () => {
  const v = llm.extractJSON('{"equivalent": true, "score": 95}');
  assert.deepEqual(v, { equivalent: true, score: 95 });
});

test("llm.extractJSON: markdown 围栏包裹的 JSON", () => {
  const text = 'Sure, here is the result:\n```json\n{"score": 80, "feedback": "good"}\n```\nHope this helps.';
  const v = llm.extractJSON(text);
  assert.deepEqual(v, { score: 80, feedback: "good" });
});

test("llm.extractJSON: 嵌套花括号", () => {
  const text = '{"outer": {"inner": {"deep": 1}}, "score": 5}';
  const v = llm.extractJSON(text);
  assert.deepEqual(v, { outer: { inner: { deep: 1 } }, score: 5 });
});

test("llm.extractJSON: 没有花括号的纯垃圾文本应该抛错", () => {
  assert.throws(() => llm.extractJSON("no json here at all, sorry"), /no JSON in llm output/);
});

test("llm.extractJSON: 花括号不闭合应该抛错", () => {
  assert.throws(() => llm.extractJSON('{"score": 5, "note": "unterminated'), /unbalanced JSON in llm output/);
});

// ---------------------------------------------------------------------------
// src/llm.js — provider=openai/anthropic 的 key 解析与响应解析(纯函数,不碰网络)
// ---------------------------------------------------------------------------

test("llm.resolveApiKey: apiKeyEnv 优先级最高,其次 apiKey 明文,最后 provider 对应的标准环境变量", () => {
  const savedOpenAI = process.env.OPENAI_API_KEY;
  const savedCustom = process.env.MY_CUSTOM_KEY;
  try {
    process.env.MY_CUSTOM_KEY = "from-env-var";
    process.env.OPENAI_API_KEY = "from-standard-env";

    // apiKeyEnv 指向的变量存在时优先于 apiKey 明文
    assert.equal(
      llm.resolveApiKey({ llm: { provider: "openai", apiKeyEnv: "MY_CUSTOM_KEY", apiKey: "plaintext-key" } }),
      "from-env-var"
    );
    // 没有 apiKeyEnv(或它指向的变量不存在)时落到 apiKey 明文
    assert.equal(
      llm.resolveApiKey({ llm: { provider: "openai", apiKeyEnv: null, apiKey: "plaintext-key" } }),
      "plaintext-key"
    );
    assert.equal(
      llm.resolveApiKey({ llm: { provider: "openai", apiKeyEnv: "NOT_SET_AT_ALL", apiKey: "plaintext-key" } }),
      "plaintext-key"
    );
    // 两个都没配时,openai/anthropic 分别回退到各自的标准环境变量名
    assert.equal(
      llm.resolveApiKey({ llm: { provider: "openai", apiKeyEnv: null, apiKey: null } }),
      "from-standard-env"
    );
    // provider 不匹配就不会去读别的 provider 的标准环境变量
    delete process.env.OPENAI_API_KEY;
    process.env.ANTHROPIC_API_KEY = "anthropic-standard";
    assert.equal(
      llm.resolveApiKey({ llm: { provider: "openai", apiKeyEnv: null, apiKey: null } }),
      null
    );
    assert.equal(
      llm.resolveApiKey({ llm: { provider: "anthropic", apiKeyEnv: null, apiKey: null } }),
      "anthropic-standard"
    );
    delete process.env.ANTHROPIC_API_KEY;
  } finally {
    if (savedOpenAI === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = savedOpenAI;
    if (savedCustom === undefined) delete process.env.MY_CUSTOM_KEY; else process.env.MY_CUSTOM_KEY = savedCustom;
  }
});

test("llm.extractOpenAIContent: 从 chat/completions 响应里取出 message.content 并去首尾空白", () => {
  const json = { choices: [{ message: { content: "  refactor this function  " } }] };
  assert.equal(llm.extractOpenAIContent(json), "refactor this function");
});

test("llm.extractOpenAIContent: 形状不对(比如空 choices)应该抛错而不是返回 undefined/崩溃在别处", () => {
  assert.throws(() => llm.extractOpenAIContent({ choices: [] }), /unexpected OpenAI response shape/);
  assert.throws(() => llm.extractOpenAIContent({}), /unexpected OpenAI response shape/);
});

test("llm.extractAnthropicContent: 从 messages 响应里取出 content[0].text 并去首尾空白", () => {
  const json = { content: [{ type: "text", text: "  refactor this function  " }] };
  assert.equal(llm.extractAnthropicContent(json), "refactor this function");
});

test("llm.extractAnthropicContent: 形状不对应该抛错", () => {
  assert.throws(() => llm.extractAnthropicContent({ content: [] }), /unexpected Anthropic response shape/);
  assert.throws(() => llm.extractAnthropicContent({}), /unexpected Anthropic response shape/);
});

// ---------------------------------------------------------------------------
// src/i18n.js
// ---------------------------------------------------------------------------

test("i18n.t: 未知/空语言回退到 en", () => {
  assert.equal(i18n.t("xx-not-a-real-lang", "blockHeader"), i18n.MESSAGES.en.blockHeader);
  assert.equal(i18n.t(null, "blockHeader"), i18n.MESSAGES.en.blockHeader);
  assert.equal(i18n.t(undefined, "blockHeader"), i18n.MESSAGES.en.blockHeader);
});

test("i18n.t: 支持 {var} 占位符替换", () => {
  const scores = i18n.t("en", "scores", { accuracy: 93, natural: 70 });
  const msg = i18n.t("en", "matchOk", { scores });
  assert.equal(msg, "✅ english-by-default: Meaning matches (accuracy 93 · naturalness 70). Pair logged to queue.");
});

test("i18n.t: 所有文档化语言(detectLanguage 可能返回的 8 种 + en 兜底)的每个 key 都能取到字符串,不抛异常", () => {
  const langs = Object.keys(i18n.MESSAGES);
  assert.deepEqual(langs.sort(), ["ar", "en", "he", "hi", "ja", "ko", "ru", "th", "zh"].sort());
  const keys = Object.keys(i18n.MESSAGES.en);
  const vars = { score: 1, hint: "h", original: "o", english: "e" };
  for (const lang of langs) {
    for (const key of keys) {
      let v;
      assert.doesNotThrow(() => { v = i18n.t(lang, key, vars); });
      assert.equal(typeof v, "string");
    }
  }
});

// ---------------------------------------------------------------------------
// src/llm.js — naturalnessOf / src/gate.js — judgePassed
// ---------------------------------------------------------------------------

test("llm.naturalnessOf: 只认布尔 natural,缺失/类型不对都是 null(未判),空 hint 也是 null", () => {
  assert.deepEqual(llm.naturalnessOf({ natural: true, naturalHint: "" }), { natural: true, naturalScore: null, naturalHint: null });
  assert.deepEqual(llm.naturalnessOf({ natural: false, naturalHint: "say X" }), { natural: false, naturalScore: null, naturalHint: "say X" });
  assert.deepEqual(llm.naturalnessOf({ natural: "false" }), { natural: null, naturalScore: null, naturalHint: null });
  assert.deepEqual(llm.naturalnessOf(null), { natural: null, naturalScore: null, naturalHint: null });
  // 没给布尔 natural 时按 naturalScore 推断(>= 70 算地道)
  assert.equal(llm.naturalnessOf({ naturalScore: 85 }).natural, true);
  assert.equal(llm.naturalnessOf({ naturalScore: "40" }).natural, false);
});

test("gate.judgePassed: equivalent 必须是布尔 true,字符串 \"false\" 不能当成通过", () => {
  const { judgePassed } = require("../src/gate");
  const cfg = { judgeThreshold: 70 };
  assert.equal(judgePassed(cfg, { equivalent: true, score: 10 }), true);
  assert.equal(judgePassed(cfg, { equivalent: "false", score: 10 }), false);
  assert.equal(judgePassed(cfg, { equivalent: false, score: 70 }), true);
  assert.equal(judgePassed(cfg, { equivalent: false, score: "abc" }), false);
});

test("state.getPending: pending.json 不存在时直接返回 null,不创建锁文件", () => {
  const statePath = path.join(HOME, "pending.json");
  fs.rmSync(statePath, { force: true });
  assert.equal(state.getPending("nobody"), null);
  assert.equal(fs.existsSync(statePath + ".lock"), false);
});

// ---------------------------------------------------------------------------
// src/eval.js
// ---------------------------------------------------------------------------

test("eval.percentile: nearest-rank,空数组返回 null", () => {
  const { percentile } = require("../src/eval");
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 95), 40);
});

test("eval.summarize: 出错不计入准确率,误放行/误拦截分开统计", () => {
  const { summarize } = require("../src/eval");
  const s = summarize([
    { id: "a", expected: true, passed: true, ms: 5 },
    { id: "b", expected: false, passed: true, ms: 7 },   // 误放行
    { id: "c", expected: true, passed: false, ms: 9 },   // 误拦截
    { id: "d", expected: false, passed: false, ms: 11 },
    { id: "e", expected: true, passed: null, ms: 100 }   // 判官出错
  ]);
  assert.equal(s.total, 5);
  assert.equal(s.judged, 4);
  assert.equal(s.errors, 1);
  assert.equal(s.accuracy, 0.5);
  assert.deepEqual(s.falsePass, ["b"]);
  assert.deepEqual(s.falseBlock, ["c"]);
  assert.equal(s.p50Ms, 9);
});

test("eval.runJudge: 用 fake-llm 跑通,FAILWORD 判不一致,其余判一致", () => {
  const { runJudge } = require("../src/eval");
  const cfg = { judgeThreshold: 70, llm: { provider: "cli", command: ["node", path.join(__dirname, "fake-llm.js")], timeoutMs: 10000 } };
  const results = runJudge(cfg, "llm", [
    { id: "ok", original: "帮我重构", rewrite: "refactor this", equivalent: true },
    { id: "bad", original: "帮我重构", rewrite: "FAILWORD delete it", equivalent: false }
  ]);
  assert.deepEqual(results.map((r) => [r.id, r.passed]), [["ok", true], ["bad", false]]);
  assert.throws(() => runJudge(cfg, "nope", []), /unknown judge/);
});

// ---------------------------------------------------------------------------
// src/judge.js — systemone 判官(用 test/fake-systemone.js 起一个本地桩服务)
// ---------------------------------------------------------------------------

const { spawn } = require("child_process");
const judge = require("../src/judge");

// judge 走 spawnSync(curl) 同步阻塞,桩服务必须在独立子进程里,否则同进程的
// http server 在阻塞期间根本没法响应。
let fakeServer;
let fakeBase;
test.before(async () => {
  fakeServer = spawn(process.execPath, [path.join(__dirname, "fake-systemone.js")], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((resolve, reject) => {
    fakeServer.stdout.on("data", (d) => {
      const m = String(d).match(/READY (\d+)/);
      if (m) resolve(m[1]);
    });
    fakeServer.on("error", reject);
  });
  fakeBase = `http://127.0.0.1:${port}`;
});
test.after(() => fakeServer && fakeServer.kill());

function systemoneCfg(judgeOverrides) {
  return {
    judgeThreshold: 70,
    llm: { provider: "cli", command: ["node", path.join(__dirname, "fake-llm.js")], timeoutMs: 10000 },
    judge: { provider: "systemone", baseUrl: fakeBase, model: "laya", apiKey: "local", apiKeyEnv: null,
      threshold: 0.5, hintFromLLM: true, timeoutMs: 3000, ...judgeOverrides }
  };
}

test("judge.systemoneVerdict: 按 wire format 取 noul 概率,score=概率×100,model 取服务端回报的实际模型", () => {
  const ok = judge.systemoneVerdict(systemoneCfg(), "帮我重构", "refactor this");
  assert.deepEqual(
    { via: ok.via, model: ok.model, equivalent: ok.equivalent, score: ok.score, natural: ok.natural, naturalScore: ok.naturalScore },
    { via: "systemone", model: "laya:multilingual", equivalent: true, score: 93, natural: true, naturalScore: 81 }
  );
  const bad = judge.systemoneVerdict(systemoneCfg(), "帮我重构并补测试", "FAILWORD refactor");
  assert.equal(bad.equivalent, false);
  assert.equal(bad.score, 12);
  assert.equal(bad.natural, false);
});

test("judge.judgeRewrite: 判不一致时向 llm 要提示;判一致时不调 llm", () => {
  const bad = judge.judgeRewrite(systemoneCfg(), "帮我重构并补测试", "FAILWORD refactor");
  assert.equal(bad.hint, "漏了测试的要求");
  const noHint = judge.judgeRewrite(systemoneCfg({ hintFromLLM: false }), "帮我重构并补测试", "FAILWORD refactor");
  assert.equal(noHint.hint, "");
});

test("judge.judgeRewrite: 服务端报错或超时都回退到 llm 判定", () => {
  const broken = judge.judgeRewrite(systemoneCfg({ model: "BROKEN" }), "帮我重构", "refactor this");
  assert.equal(broken.via, "llm-fallback");
  assert.equal(broken.equivalent, true);
  const slow = judge.judgeRewrite(systemoneCfg({ model: "SLOW", timeoutMs: 300 }), "帮我重构", "refactor this");
  assert.equal(slow.via, "llm-fallback");
});

test("judge.judgeRewrite: provider=llm 时不碰 systemone", () => {
  const v = judge.judgeRewrite(systemoneCfg({ provider: "llm", baseUrl: "http://127.0.0.1:1" }), "帮我重构", "refactor this");
  assert.equal(v.via, "llm");
  assert.equal(v.stage2, false);
  assert.equal(v.equivalent, true);
});

test("judge 两阶段: 第一阶段两项都过线就不调 llm 生成", () => {
  const ok = judge.judgeRewrite(systemoneCfg(), "帮我重构", "refactor this");
  assert.equal(ok.stage2, false);
  assert.equal(ok.naturalHint, null);
});

test("judge 两阶段: 没过线的才生成 —— 准确性给提示,地道性给更地道的说法", () => {
  const bad = judge.judgeRewrite(systemoneCfg(), "帮我重构并补测试", "FAILWORD refactor");
  assert.equal(bad.stage2, true);
  assert.equal(bad.hint, "漏了测试的要求");
  assert.equal(bad.naturalHint, "Please also add tests for it.");
  // 地道性门槛调低到 20:0.3 → 30 分算过线,只补提示不给改写
  const onlyHint = judge.judgeRewrite(systemoneCfg({ naturalThreshold: 20 }), "帮我重构并补测试", "FAILWORD refactor");
  assert.equal(onlyHint.natural, true);
  assert.equal(onlyHint.naturalHint, null);
  assert.equal(onlyHint.hint, "漏了测试的要求");
  // 门槛调高到 90:意思对了(0.93)但 81 分不够地道 → 只给改写
  const onlyNatural = judge.judgeRewrite(systemoneCfg({ naturalThreshold: 90 }), "帮我重构", "refactor this");
  assert.equal(onlyNatural.equivalent, true);
  assert.equal(onlyNatural.hint, "");
  assert.equal(onlyNatural.naturalHint, "Please also add tests for it.");
  // 两个开关都关:第二阶段整个跳过
  const none = judge.judgeRewrite(systemoneCfg({ hintFromLLM: false, naturalFromLLM: false }), "帮我重构并补测试", "FAILWORD refactor");
  assert.equal(none.stage2, false);
});

test("judge.applyNaturalThreshold: llm 判官按门槛重算 natural,过线就丢掉改写建议", () => {
  const cfg = { judge: { naturalThreshold: 50 } };
  const v = judge.applyNaturalThreshold(cfg, { naturalScore: 55, natural: false, naturalHint: "x" });
  assert.equal(v.natural, true);
  assert.equal(v.naturalHint, null);
  const w = judge.applyNaturalThreshold({ judge: {} }, { naturalScore: 55, natural: true, naturalHint: "x" });
  assert.equal(w.natural, false);
  assert.equal(w.naturalHint, "x");
  assert.equal(judge.applyNaturalThreshold(cfg, { naturalScore: null, natural: null }).natural, null);
});

test("turns: 每轮追加一行,超限裁到最近 KEEP 行", () => {
  const turns = require("../src/turns");
  const fs = require("fs");
  try { fs.unlinkSync(turns.turnsPath()); } catch (_) {}
  turns.appendTurn({ original: "帮我重构", text: "refactor", passed: true, accuracy: 93, naturalScore: 81, via: "systemone" });
  const [row] = turns.loadTurns();
  assert.equal(row.original, "帮我重构");
  assert.equal(row.accuracy, 93);
  assert.equal(row.passed, true);
  const big = "x".repeat(2000);
  // 每行约 600 字节(original 截到 500),600 行必然越过 256KB 上限触发裁剪
  for (let i = 0; i < 600; i++) turns.appendTurn({ original: big, text: String(i) });
  const all = turns.loadTurns(10000);
  assert.ok(all.length < 600, `kept ${all.length}`);
  assert.equal(all[all.length - 1].text, "599");
});

test("gate.judgePassed: systemone 判官只认 equivalent,score 不能按 judgeThreshold 二次放行", () => {
  const { judgePassed } = require("../src/gate");
  assert.equal(judgePassed({ judgeThreshold: 70 }, { via: "systemone", equivalent: false, score: 75 }), false);
  assert.equal(judgePassed({ judgeThreshold: 70 }, { via: "systemone", equivalent: true, score: 55 }), true);
});

test("judge.extractNoul: 形状不对抛错,不返回 undefined", () => {
  assert.equal(judge.extractNoul({ answers: { equivalent: { type: "noul", noul: 0.7 } } }, "equivalent"), 0.7);
  assert.throws(() => judge.extractNoul({ answers: {} }, "equivalent"), /unexpected systemone response/);
  assert.throws(() => judge.extractNoul({ answers: { equivalent: { noul: "0.7" } } }, "equivalent"), /unexpected/);
});

test("judge.resolveJudgeKey: apiKeyEnv > apiKey > TYPESAFE_API_KEY", () => {
  const saved = { A: process.env.EBD_TEST_JUDGE_KEY, T: process.env.TYPESAFE_API_KEY };
  try {
    process.env.EBD_TEST_JUDGE_KEY = "from-env";
    process.env.TYPESAFE_API_KEY = "from-typesafe";
    assert.equal(judge.resolveJudgeKey({ apiKeyEnv: "EBD_TEST_JUDGE_KEY", apiKey: "plain" }), "from-env");
    assert.equal(judge.resolveJudgeKey({ apiKeyEnv: null, apiKey: "plain" }), "plain");
    assert.equal(judge.resolveJudgeKey({ apiKeyEnv: null, apiKey: null }), "from-typesafe");
    delete process.env.TYPESAFE_API_KEY;
    assert.equal(judge.resolveJudgeKey({ apiKeyEnv: null, apiKey: null }), null);
  } finally {
    for (const [k, v] of [["EBD_TEST_JUDGE_KEY", saved.A], ["TYPESAFE_API_KEY", saved.T]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
// 审计修复回归测试(fix/audit-p0-hardening)
// ---------------------------------------------------------------------------

const config = require("../src/config");
const gate = require("../src/gate");
const web = require("../src/web");
const http = require("http");

const FAKE_LLM = path.join(__dirname, "fake-llm.js");

function gateCfg(overrides) {
  return {
    ...config.DEFAULTS,
    mode: "block",
    llm: { ...config.DEFAULTS.llm, provider: "cli", command: ["node", FAKE_LLM] },
    ...(overrides || {})
  };
}

// 用一个"被调用就留痕"的 LLM 命令,证明某条路径根本没有调用 LLM
function tracingCfg(mode, markerPath) {
  const script = `require("fs").appendFileSync(${JSON.stringify(markerPath)}, "called\\n"); console.log("Translated text")`;
  return gateCfg({ mode, llm: { ...config.DEFAULTS.llm, provider: "cli", command: ["node", "-e", script] } });
}

function startBlocked(cfg, sid, text) {
  state.clearPending(sid);
  const r = gate.decide(cfg, sid, text || "帮我重构这个函数", "test");
  assert.equal(r.action, "block");
  assert.ok(state.getPending(sid));
}

test("E1 gate: pending 态下斜杠命令 / ! 透传直接放行,不动 pending 也不入队", () => {
  const cfg = gateCfg();
  queue.saveQueue([]);
  startBlocked(cfg, "e1-slash");
  for (const cmd of ["/help", "/clear", "/plugin:install foo", "/compact keep the API notes", "!ls -la"]) {
    const r = gate.decide(cfg, "e1-slash", cmd, "test");
    assert.equal(r.action, "allow", cmd);
    assert.ok(state.getPending("e1-slash"), "pending 应保留: " + cmd);
  }
  assert.equal(queue.loadQueue().length, 0);
  state.clearPending("e1-slash");
});

test("E1 gate: pending 态下以路径开头的英文重写(/usr/local ...)不算斜杠命令,仍走语义判定", () => {
  assert.equal(gate.isCommandPassthrough("/usr/local/bin is where it should go"), false);
  assert.equal(gate.isCommandPassthrough("/help"), true);
  const cfg = gateCfg();
  queue.saveQueue([]);
  startBlocked(cfg, "e1-path");
  const r = gate.decide(cfg, "e1-path", "/usr/local/bin please refactor this function", "test");
  assert.equal(r.action, "allow");
  assert.equal(state.getPending("e1-path"), null);
  assert.equal(queue.loadQueue().at(-1).mode, "rewrite");
});

test("E1 gate: pending 态下 cancel / 取消 清掉 pending,block 并提示已取消,不入队", () => {
  const cfg = gateCfg();
  for (const word of ["cancel", "  Cancel ", "取消"]) {
    queue.saveQueue([]);
    startBlocked(cfg, "e1-cancel");
    const r = gate.decide(cfg, "e1-cancel", word, "test");
    assert.equal(r.action, "block", word);
    assert.equal(r.reason, i18n.t("zh", "cancelled"));
    assert.equal(state.getPending("e1-cancel"), null);
    assert.equal(queue.loadQueue().length, 0);
    // 取消后下一条无关英文 prompt 正常放行,不会被旧原文拦住
    assert.equal(gate.decide(cfg, "e1-cancel", "just a normal english prompt", "test").action, "allow");
  }
  assert.deepEqual(config.DEFAULTS.cancelWords, ["cancel", "取消"]);
});

test("E1 detect.isCancel: 整句精确匹配,不是包含匹配", () => {
  assert.equal(detect.isCancel("cancel", ["cancel", "取消"]), true);
  assert.equal(detect.isCancel("取消", ["cancel", "取消"]), true);
  assert.equal(detect.isCancel("cancel the subscription flow", ["cancel"]), false);
  assert.equal(detect.isCancel("cancel", undefined), false);
});

test("漏项1 gate: pending 态下命中紧急词 -> 清 pending + 按 stopword 入队 + 放行", () => {
  const cfg = gateCfg();
  queue.saveQueue([]);
  startBlocked(cfg, "miss1");
  const r = gate.decide(cfg, "miss1", "紧急:线上挂了快看看", "test");
  assert.equal(r.action, "allow");
  assert.equal(state.getPending("miss1"), null);
  const last = queue.loadQueue().at(-1);
  assert.equal(last.mode, "stopword");
  assert.equal(last.skipped, true);
  assert.equal(last.original, "紧急:线上挂了快看看");
  assert.equal(last.english, null);

  // 紧急输入本身是英文时,记录被放下的非英文原文,而不是这句英文
  queue.saveQueue([]);
  startBlocked(cfg, "miss1", "帮我写一个排序算法");
  const r2 = gate.decide(cfg, "miss1", "urgent: prod is down, look now", "test");
  assert.equal(r2.action, "allow");
  assert.equal(state.getPending("miss1"), null);
  assert.equal(queue.loadQueue().at(-1).original, "帮我写一个排序算法");
});

test("E2-log gate: log 模式不同步调用翻译、english 记 null、不注入 additionalContext", () => {
  const marker = path.join(TMP_HOME, "log-llm-called");
  fs.rmSync(marker, { force: true });
  queue.saveQueue([]);
  const r = gate.decide(tracingCfg("log", marker), "e2-log", "帮我写个爬虫", "test");
  assert.equal(r.action, "allow");
  assert.equal(r.additionalContext, undefined);
  assert.equal(r.systemMessage, undefined);
  assert.equal(fs.existsSync(marker), false, "log 模式不应调用 LLM");
  const last = queue.loadQueue().at(-1);
  assert.equal(last.mode, "log");
  assert.equal(last.english, null);
});

test("E2-warn gate: warn 模式仍翻译,但上下文措辞是仅供参考、用户原文为准", () => {
  const marker = path.join(TMP_HOME, "warn-llm-called");
  fs.rmSync(marker, { force: true });
  queue.saveQueue([]);
  const r = gate.decide(tracingCfg("warn", marker), "e2-warn", "帮我写个爬虫", "test");
  assert.equal(r.action, "allow");
  assert.equal(fs.existsSync(marker), true);
  assert.match(r.additionalContext, /for reference only; the user's original prompt is authoritative/);
  assert.doesNotMatch(r.additionalContext, /treat this English version as the user's request/);
  assert.match(r.additionalContext, /Translated text/);
  assert.equal(queue.loadQueue().at(-1).english, "Translated text");
});

test("E3 llm.extractJSON: 字符串里的花括号/转义引号不参与配平", () => {
  assert.deepEqual(
    llm.extractJSON('Result: {"hint": "use {} not }", "score": 40} trailing } junk'),
    { hint: "use {} not }", score: 40 }
  );
  assert.deepEqual(
    llm.extractJSON('{"feedback": "say \\"hi}\\" instead", "better": "a \\\\ b {"}'),
    { feedback: 'say "hi}" instead', better: "a \\ b {" }
  );
  assert.throws(() => llm.extractJSON('{"hint": "unterminated }'), /unbalanced JSON in llm output/);
});

test("漏项2 config: 默认 LLM 超时 20s,hooks.json 的 timeout(秒)仍大于它", () => {
  assert.equal(config.DEFAULTS.llm.timeoutMs, 20000);
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "hooks", "hooks.json"), "utf8"));
  const hookTimeoutSec = hooks.hooks.UserPromptSubmit[0].hooks[0].timeout;
  assert.ok(hookTimeoutSec * 1000 > config.DEFAULTS.llm.timeoutMs, `hook timeout ${hookTimeoutSec}s 必须 > timeoutMs`);
  assert.ok(hookTimeoutSec < 120, "hook timeout 应随 timeoutMs 一起下调");
  const bin = fs.readFileSync(path.join(__dirname, "..", "bin", "ebd.js"), "utf8");
  assert.equal(hookTimeoutSec, config.HOOK_TIMEOUT_SEC, "hooks.json 与 config.HOOK_TIMEOUT_SEC 一致");
  assert.match(bin, /timeout: HOOK_TIMEOUT_SEC \}/, "ebd install 写入的 timeout 用同一个常量");
});

test("漏项2 config: 升级用户 config.json 里钉死的旧默认 90000 不再生效,实际超时始终低于 hook 超时", () => {
  const p = path.join(HOME, "config.json");
  const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "hooks", "hooks.json"), "utf8"));
  const hookBudgetMs = hooks.hooks.UserPromptSubmit[0].hooks[0].timeout * 1000;
  try {
    // 模拟旧版 saveConfig:整份合并配置(含旧默认 timeoutMs 90000)落盘
    fs.writeFileSync(p, JSON.stringify({ ...config.DEFAULTS, mode: "warn", llm: { ...config.DEFAULTS.llm, timeoutMs: 90000 } }));
    let cfg = config.loadConfig();
    assert.equal(cfg.mode, "warn");
    assert.equal(cfg.llm.timeoutMs, config.DEFAULTS.llm.timeoutMs);
    assert.ok(cfg.llm.timeoutMs < hookBudgetMs);

    // 再存一次:等于默认值的 timeoutMs 不落盘,以后调默认值不会再被钉住
    config.saveConfig(cfg);
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.equal(saved.mode, "warn");
    assert.equal("timeoutMs" in saved.llm, false);
    assert.equal(config.loadConfig().llm.timeoutMs, config.DEFAULTS.llm.timeoutMs);

    // 用户主动设的值保留,但超过 hook 预算的被夹到上限以内
    fs.writeFileSync(p, JSON.stringify({ llm: { timeoutMs: 30000 } }));
    assert.equal(config.loadConfig().llm.timeoutMs, 30000);
    fs.writeFileSync(p, JSON.stringify({ llm: { timeoutMs: 300000 } }));
    cfg = config.loadConfig();
    assert.equal(cfg.llm.timeoutMs, config.MAX_LLM_TIMEOUT_MS);
    assert.ok(cfg.llm.timeoutMs < hookBudgetMs);
  } finally {
    fs.rmSync(p, { force: true });
  }
});

test("E9 web.isAllowedHost: 只放行回环地址 Host", () => {
  for (const h of ["127.0.0.1", "127.0.0.1:4173", "localhost", "LOCALHOST:8080", "[::1]", "[::1]:4173"]) {
    assert.equal(web.isAllowedHost(h), true, h);
  }
  for (const h of ["evil.com", "evil.com:4173", "127.0.0.1.evil.com", "localhost.evil.com", "", undefined, "127.0.0.1:abc"]) {
    assert.equal(web.isAllowedHost(h), false, String(h));
  }
});

test("E9 web.startServer: 非本机 Host 头返回 403,本机 Host 正常 200", async () => {
  const origLog = console.log;
  console.log = () => {};
  const server = web.startServer({}, 0);
  try {
    await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
    const port = server.address().port;
    const get = (host) => new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/api/stats", headers: { Host: host } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(await get("attacker.example:" + port), 403);
    assert.equal(await get("127.0.0.1:" + port), 200);
    assert.equal(await get("localhost:" + port), 200);
  } finally {
    console.log = origLog;
    await new Promise((r) => server.close(r));
  }
});

test("E7 config.saveConfig: config.json 权限为 0600(含已存在的 0644 旧文件)", () => {
  const p = path.join(HOME, "config.json");
  fs.writeFileSync(p, "{}\n", { mode: 0o644 });
  fs.chmodSync(p, 0o644);
  config.saveConfig({ mode: "block" });
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  fs.rmSync(p);
  config.saveConfig({ mode: "warn" });
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  fs.rmSync(p);
});

test("E4 detect.isNonEnglish: ~~~ 围栏与 4+ 反引号围栏(内嵌 ```)里的非英文不计入", () => {
  assert.equal(detect.isNonEnglish("explain this:\n~~~\n// 中文注释\n~~~"), false);
  assert.equal(detect.isNonEnglish("explain this:\n````md\n```js\n// 中文注释\n```\n说明文字\n````"), false);
  // 内层 ``` 不能提前闭合外层 ````:否则 "说明文字" 会漏在外面被判成非英文
  assert.equal(detect.stripQuoted("````\n```\n中文\n```\n说明\n````").includes("说明"), false);
  // ~~~ 不能被 ``` 闭合
  assert.equal(detect.isNonEnglish("~~~\ncode\n```\n中文正文"), true);
  // 围栏之外的非英文正文照常判定
  assert.equal(detect.isNonEnglish("解释一下:\n~~~\nconst x = 1;\n~~~"), true);
});

test("E6 bin/ebd.shouldGateArg: 已存在路径、flag、路径形态参数不进关卡,自然语言才进", () => {
  const { shouldGateArg } = require("../bin/ebd.js");
  const existing = path.join(TMP_HOME, "报告文件.md");
  fs.writeFileSync(existing, "x");
  try {
    const rel = path.relative(process.cwd(), existing);
    assert.equal(shouldGateArg("帮我重构这个函数"), true);
    assert.equal(shouldGateArg("please refactor"), false);
    assert.equal(shouldGateArg(existing), false);
    assert.equal(shouldGateArg(rel), false);
    for (const a of ["--prompt=帮我重构", "-m", "./报告.md", "../文档/说明.md", "/tmp/中文目录", "~/文档/笔记.md"]) {
      assert.equal(shouldGateArg(a), false, a);
    }
  } finally {
    fs.rmSync(existing, { force: true });
  }
});

test("E5 detect.hasStopword: ASCII 词按词边界匹配,非 ASCII 词仍是包含匹配", () => {
  assert.equal(detect.hasStopword("pasapalabra is a game show", ["asap"]), false);
  assert.equal(detect.hasStopword("incidentally, refactor this", ["incident"]), false);
  assert.equal(detect.hasStopword("hotfixes are bad", ["hotfix"]), false);
  assert.equal(detect.hasStopword("need this ASAP!", ["asap"]), true);
  assert.equal(detect.hasStopword("hotfix: 线上挂了", ["hotfix"]), true);
  assert.equal(detect.hasStopword("这是紧急情况", ["紧急"]), true);
  assert.equal(detect.hasStopword("这个线上事故要处理", ["线上事故"]), true);
  assert.equal(detect.hasStopword("needs c++ help", ["c++"]), true); // 正则元字符被转义
});

test("E10 config.withLock: 陈旧锁(>10s)被 rename 抢占后清理,fn 正常执行且不留残留文件", () => {
  const dir = fs.mkdtempSync(path.join(TMP_HOME, "lock-"));
  const lockPath = path.join(dir, "x.lock");
  fs.writeFileSync(lockPath, "");
  const old = new Date(Date.now() - 60 * 1000);
  fs.utimesSync(lockPath, old, old);
  const result = config.withLock(lockPath, () => {
    assert.equal(fs.existsSync(lockPath), true, "持锁期间锁文件存在");
    return 42;
  });
  assert.equal(result, 42);
  assert.deepEqual(fs.readdirSync(dir), [], "锁和 rename 出来的 .stale 文件都应已删除");
});

test("E10 config.withLock: 未过期的锁不会被抢,超时抛错", { timeout: 15000 }, () => {
  const dir = fs.mkdtempSync(path.join(TMP_HOME, "lock-"));
  const lockPath = path.join(dir, "y.lock");
  fs.writeFileSync(lockPath, "");
  assert.throws(() => config.withLock(lockPath, () => 1), /lock timeout/);
  assert.deepEqual(fs.readdirSync(dir), ["y.lock"]);
});

test("E10 config.breakStaleLock: 同一把陈旧锁只有一个进程能抢到(rename 原子),误抢到新锁会还原", () => {
  const dir = fs.mkdtempSync(path.join(TMP_HOME, "lock-"));
  const lockPath = path.join(dir, "z.lock");
  fs.writeFileSync(lockPath, "");
  const old = new Date(Date.now() - 60 * 1000);
  fs.utimesSync(lockPath, old, old);
  config.breakStaleLock(lockPath); // 第一个清理者成功
  assert.deepEqual(fs.readdirSync(dir), []);
  // 第二个同时判定"陈旧"的进程:rename 拿到 ENOENT,不会去删别人后来建的锁
  assert.throws(() => config.breakStaleLock(lockPath), { code: "ENOENT" });

  // 判定陈旧之后、rename 之前,锁已被别人换成新锁:rename 抢到的是新锁,要还原回去
  fs.writeFileSync(lockPath, "fresh");
  config.breakStaleLock(lockPath);
  assert.deepEqual(fs.readdirSync(dir), ["z.lock"]);
  assert.equal(fs.readFileSync(lockPath, "utf8"), "fresh");
});

// ---------------------------------------------------------------------------
// 每一轮的两个分数:准确性 + 地道性
// ---------------------------------------------------------------------------

test("llm.clampScore / roundScores: 分数规整到 0-100 整数,无效值是 null", () => {
  assert.equal(llm.clampScore("87.6"), 88);
  assert.equal(llm.clampScore(140), 100);
  assert.equal(llm.clampScore(-3), 0);
  assert.equal(llm.clampScore("abc"), null);
  assert.equal(llm.clampScore(undefined), null);
  assert.deepEqual(
    llm.roundScores({ score: 92, natural: false, naturalScore: 60, naturalHint: "Say it like this." }),
    { accuracy: 92, natural: false, naturalScore: 60, naturalHint: "Say it like this." }
  );
});

test("state.setPending: 同一句原文的每一轮都累积进 rounds,换了原文就从头记", () => {
  state.clearPending("sess-rounds");
  state.setPending("sess-rounds", "原文A", "zh");
  state.setPending("sess-rounds", "原文A", "zh", { text: "try 1", accuracy: 40, naturalScore: 80, ts: 1 });
  state.setPending("sess-rounds", "原文A", "zh", { text: "try 2", accuracy: 60, naturalScore: 70, ts: 2 });
  assert.deepEqual(state.getPending("sess-rounds").rounds.map((r) => r.text), ["try 1", "try 2"]);
  state.setPending("sess-rounds", "原文B", "zh");
  assert.deepEqual(state.getPending("sess-rounds").rounds, []);
  state.clearPending("sess-rounds");
});

test("queue.averageOf: 只算有效数值,没有就是 null", () => {
  assert.equal(queue.averageOf([{ a: 80 }, { a: 91 }, { a: null }, {}], "a"), 86);
  assert.equal(queue.averageOf([{ a: null }], "a"), null);
});

test("gate.decide: 每一轮都给出准确性/地道性两个分数,放行时连同各轮记录一起入队", () => {
  const cfg = { ...config.loadConfig(), mode: "block", llm: { provider: "cli", command: ["node", FAKE_LLM], timeoutMs: 10000 } };
  const sid = "sess-two-scores";
  state.clearPending(sid);
  assert.equal(gate.decide(cfg, sid, "帮我重构这个函数", "test").action, "block");

  const miss = gate.decide(cfg, sid, "FAILWORD rewrite it", "test");
  assert.equal(miss.action, "block");
  assert.match(miss.reason, /准确性 40 · 地道性 82/);

  const ok = gate.decide(cfg, sid, "please refactor this function", "test");
  assert.equal(ok.action, "allow");
  assert.match(ok.systemMessage, /准确性 95 · 地道性 55/);
  assert.match(ok.systemMessage, /更地道的说法: Please refactor this function\./);

  const entry = queue.loadQueue().filter((e) => e.original === "帮我重构这个函数").pop();
  assert.equal(entry.accuracy, 95);
  assert.equal(entry.naturalScore, 55);
  assert.deepEqual(entry.rounds.map((r) => [r.text, r.accuracy, r.naturalScore]), [
    ["FAILWORD rewrite it", 40, 82],
    ["please refactor this function", 95, 55]
  ]);
});

// ---- 模型提供方(providers / models),用 fake-gateway 模拟 CLIProxyAPI 这类网关 ----
const providers = require("../src/providers");
const providerCli = require("../src/provider-cli");

let gateway;
let gatewayBase;
test.before(async () => {
  gateway = spawn(process.execPath, [path.join(__dirname, "fake-gateway.js")], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((resolve, reject) => {
    gateway.stdout.on("data", (d) => {
      const m = String(d).match(/READY (\d+)/);
      if (m) resolve(m[1]);
    });
    gateway.on("error", reject);
  });
  gatewayBase = `http://127.0.0.1:${port}`;
});
test.after(() => gateway && gateway.kill());

function lastGatewayCall() {
  const r = require("child_process").spawnSync("curl", ["-sS", `${gatewayBase}/_last`], { encoding: "utf8" });
  return JSON.parse(r.stdout);
}

function providerCfg(extra) {
  return {
    judgeThreshold: 70,
    llm: { provider: "cli", command: ["node", path.join(__dirname, "fake-llm.js")], timeoutMs: 10000 },
    judge: { provider: "llm", naturalThreshold: 70 },
    providers: {
      proxy: { api: "chat", baseUrl: `${gatewayBase}/v1`, apiKeyEnv: "EBD_TEST_GATEWAY_KEY", headers: { "X-Ebd-Extra": "hi" } },
      claudegw: { api: "messages", baseUrl: `${gatewayBase}/v1`, apiKey: "sk-test", defaultModel: "claude-sonnet-4-5" },
      resp: { api: "responses", baseUrl: gatewayBase + "/v1/", auth: "bearer", apiKey: "sk-test", defaultModel: "gpt-5-codex" }
    },
    models: {},
    ...extra
  };
}

test("providers.resolveTarget: 没配 providers 时用旧版 llm;用途没绑跟随 default;refine 先跟随 judge", () => {
  const legacy = providers.resolveTarget({ llm: { provider: "openai", model: null } }, "judge");
  assert.equal(legacy.conn.api, "chat");
  assert.equal(legacy.model, "gpt-4o-mini");
  assert.equal(legacy.via, "llm");
  const cfg = providerCfg({ models: { default: { provider: "proxy", model: "gemini-2.5-flash" }, judge: { provider: "claudegw" } } });
  assert.deepEqual([providers.resolveTarget(cfg, "translate").name, providers.resolveTarget(cfg, "translate").model], ["proxy", "gemini-2.5-flash"]);
  assert.deepEqual([providers.resolveTarget(cfg, "judge").name, providers.resolveTarget(cfg, "judge").model], ["claudegw", "claude-sonnet-4-5"]);
  const refine = providers.resolveTarget(cfg, "refine");
  assert.equal(refine.name, "claudegw");
  assert.equal(refine.via, "judge");
  assert.throws(() => providers.resolveTarget(providerCfg({ models: { default: { provider: "gone" } } }), "judge"), /"gone".*not found/);
});

test("providers.callConnection: chat / responses / messages 三种协议都能调,key、header、anthropic-version 都带上", () => {
  process.env.EBD_TEST_GATEWAY_KEY = "sk-test";
  const cfg = providerCfg();
  const say = "Translate this: 你好";
  assert.equal(providers.callConnection("proxy", cfg.providers.proxy, "gemini-2.5-flash", say, 5000), "Please refactor this function to be more readable");
  assert.deepEqual(lastGatewayCall(), { api: "chat", auth: "bearer", model: "gemini-2.5-flash", extra: "hi" });
  assert.equal(providers.callConnection("resp", cfg.providers.resp, "gpt-5-codex", say, 5000), "Please refactor this function to be more readable");
  assert.equal(lastGatewayCall().api, "responses");
  // messages 的 baseUrl 带不带 /v1 都行;thinking 块被跳过
  assert.equal(providers.callConnection("claudegw", cfg.providers.claudegw, "claude-sonnet-4-5", say, 5000), "Please refactor this function to be more readable");
  assert.deepEqual(lastGatewayCall(), { api: "messages", auth: "x-api-key", model: "claude-sonnet-4-5", extra: null, version: "2023-06-01" });
  // 没模型时报清楚的错;key 错时把网关的错误带出来
  assert.throws(() => providers.callConnection("proxy", cfg.providers.proxy, null, say, 5000), /no model for provider "proxy"/);
  assert.throws(() => providers.callConnection("x", { api: "chat", baseUrl: `${gatewayBase}/v1`, apiKey: "wrong" }, "m", say, 5000), /invalid api key/);
});

test("providers.listModels: chat 走 {base}/models,messages 走 {root}/v1/models", () => {
  process.env.EBD_TEST_GATEWAY_KEY = "sk-test";
  const cfg = providerCfg();
  assert.deepEqual(providers.listModels("proxy", cfg.providers.proxy, 5000), ["gemini-2.5-flash", "gpt-5-codex", "claude-sonnet-4-5"]);
  assert.equal(providers.listModels("claudegw", cfg.providers.claudegw, 5000).length, 3);
  assert.throws(() => providers.listModels("c", { api: "cli", command: ["claude"] }, 5000), /no model list/);
});

test("provider-cli: 用预设加 CLIProxyAPI,第一个成为默认;正在用的不能直接删;model 绑定和 --follow", () => {
  const cfg = { llm: { provider: "cli", command: ["claude"], timeoutMs: 5000 }, providers: {}, models: {} };
  const r = providerCli.cmdProvider(cfg, ["add", "cliproxy", "--preset", "cliproxyapi", "--model", "gemini-2.5-flash", "--header", "X-Team: a"]);
  assert.equal(r.changed, true);
  assert.deepEqual(cfg.providers.cliproxy, { api: "chat", baseUrl: "http://127.0.0.1:8317/v1", apiKeyEnv: "CLIPROXY_API_KEY", defaultModel: "gemini-2.5-flash", headers: { "X-Team": "a" } });
  assert.deepEqual(cfg.models.default, { provider: "cliproxy", model: "gemini-2.5-flash" });
  providerCli.cmdProvider(cfg, ["add", "local", "--preset", "claude-cli"]);
  assert.deepEqual(cfg.models.default, { provider: "cliproxy", model: "gemini-2.5-flash" }, "已有默认时不覆盖");
  providerCli.cmdModel(cfg, ["judge", "local", "sonnet"]);
  assert.deepEqual(cfg.models.judge, { provider: "local", model: "sonnet" });
  assert.throws(() => providerCli.cmdProvider(cfg, ["rm", "local"]), /正被 judge 使用/);
  const listing = providerCli.cmdModel(cfg, []).lines.join("\n");
  assert.match(listing, /judge\s+local \/ sonnet/);
  assert.match(listing, /refine\s+跟随 judge → local \/ sonnet/);
  assert.match(listing, /translate\s+跟随 default → cliproxy \/ gemini-2.5-flash/);
  providerCli.cmdModel(cfg, ["judge", "--follow"]);
  assert.equal(cfg.models.judge, undefined);
  providerCli.cmdProvider(cfg, ["rm", "cliproxy", "--force"]);
  assert.equal(cfg.models.default, undefined);
  assert.throws(() => providerCli.cmdModel(cfg, ["judge", "nope"]), /没有提供方 nope/);
  assert.throws(() => providerCli.cmdModel(cfg, ["typo", "local"]), /未知用途/);
  assert.throws(() => providerCli.cmdProvider(cfg, ["add", "x", "--api", "chat"]), /--base-url is required/);
  assert.throws(() => providerCli.cmdProvider(cfg, ["add", "openai", "--preset", "openai"]), /保留名/);
});

test("provider-cli test: 一次真实调用并报告延迟", () => {
  process.env.EBD_TEST_GATEWAY_KEY = "sk-test";
  const cfg = providerCfg();
  let t = 1000;
  const r = providerCli.cmdProvider(cfg, ["test", "claudegw"], { now: () => (t += 42) });
  assert.match(r.lines[0], /✅ claudegw \/ claude-sonnet-4-5 可用,42ms/);
});

test("provider-cli test: 提供方没有默认模型时用绑定里的模型", () => {
  process.env.EBD_TEST_GATEWAY_KEY = "sk-test";
  const cfg = providerCfg({ models: { default: { provider: "proxy", model: "gpt-5-codex" } } });
  const r = providerCli.cmdProvider(cfg, ["test", "proxy"]);
  assert.match(r.lines[0], /✅ proxy \/ gpt-5-codex 可用/);
  assert.equal(lastGatewayCall().model, "gpt-5-codex");
});

test("gate 端到端: 判定走 models.judge 绑定的网关,翻译仍走 default", () => {
  process.env.EBD_TEST_GATEWAY_KEY = "sk-test";
  const { decide } = require("../src/gate");
  const cfg = providerCfg({
    mode: "block", stopwords: [], giveupWords: ["giveup"], cancelWords: ["cancel"], queueSize: 100,
    models: { judge: { provider: "proxy", model: "gemini-2.5-flash" } }
  });
  decide(cfg, "prov-1", "帮我重构这个函数", "test");
  const r = decide(cfg, "prov-1", "please refactor this function", "test");
  assert.equal(r.action, "allow");
  assert.equal(lastGatewayCall().model, "gemini-2.5-flash");
});

// ---- 快速判官:ANE 版 Laya 的 96 token 上限 ----
function lastSystemoneRequest() {
  const r = require("child_process").spawnSync("curl", ["-sS", `${fakeBase}/_last`], { encoding: "utf8" });
  return JSON.parse(r.stdout);
}

test("judge.truncationOf: 读 laya-coreml 在 usage 里报的截断", () => {
  assert.equal(judge.truncationOf({ usage: { state_tokens_dropped: 74, truncated: true } }), 74);
  assert.equal(judge.truncationOf({ usage: { truncated: true } }), 1);
  assert.equal(judge.truncationOf({ usage: { truncated: 2 } }), 1);
  assert.equal(judge.truncationOf({ usage: { truncated: false, state_tokens_dropped: 0 } }), 0);
  assert.equal(judge.truncationOf({ usage: { state_tokens_dropped: true } }), 0, "布尔不算 token 数");
  assert.equal(judge.truncationOf({ usage: { input_tokens: 42 } }), 0);
  assert.equal(judge.truncationOf({}), 0);
});

test("judge: questions=compact 时发短问题(给 96 token 的 ANE 模型留位置)", () => {
  judge.systemoneVerdict(systemoneCfg({ questions: "compact" }), "帮我重构", "refactor this");
  const sent = lastSystemoneRequest().questions;
  assert.deepEqual(sent, judge.QUESTIONS_COMPACT);
  assert.ok(sent.equivalent.instructions.length < 60);
  judge.systemoneVerdict(systemoneCfg(), "帮我重构", "refactor this");
  assert.ok(lastSystemoneRequest().questions.equivalent.instructions.length > 150, "默认仍是完整问题");
});

test("judge: 输入被截断的那轮改用 llm 判;onTruncate=keep 时照用决策模型", () => {
  const cut = judge.judgeRewrite(systemoneCfg(), "LONGSTATE 帮我重构这个函数", "refactor this function");
  assert.equal(cut.via, "llm-fallback");
  assert.equal(cut.fallback, "truncated");
  assert.equal(cut.score, 95, "分数来自 llm 判官");
  const kept = judge.judgeRewrite(systemoneCfg({ onTruncate: "keep" }), "LONGSTATE 帮我重构这个函数", "refactor this function");
  assert.equal(kept.via, "systemone");
  assert.equal(kept.truncated, 74);
  const ok = judge.judgeRewrite(systemoneCfg(), "帮我重构", "refactor this");
  assert.equal(ok.via, "systemone");
  assert.equal(ok.truncated, 0);
  const broken = judge.judgeRewrite(systemoneCfg({ model: "BROKEN" }), "帮我重构", "refactor this");
  assert.equal(broken.fallback, "error");
});

test("eval: 统计被截断的条数;--preset / --questions 只对这次评测生效", () => {
  const { summarize, run } = require("../src/eval");
  const s = summarize([
    { id: "a", expected: true, passed: true, ms: 5, truncated: 0 },
    { id: "b", expected: false, passed: true, ms: 6, truncated: 30 }
  ]);
  assert.deepEqual(s.truncated, ["b"]);
  const casesFile = path.join(TMP_HOME, "ane-cases.json");
  fs.writeFileSync(casesFile, JSON.stringify([
    { id: "short", lang: "zh", original: "帮我重构", rewrite: "refactor this", equivalent: true },
    { id: "long", lang: "zh", original: "LONGSTATE 帮我重构这个很长的函数", rewrite: "refactor this long function", equivalent: true }
  ]));
  const cfg = systemoneCfg();
  const logs = [];
  const orig = console.log;
  console.log = (x) => logs.push(String(x));
  try {
    run(cfg, ["--judge", "systemone", "--cases", casesFile, "--preset", "laya-coreml-ane", "--base-url", fakeBase, "--json"]);
  } finally {
    console.log = orig;
  }
  const report = JSON.parse(logs.join("\n"));
  assert.deepEqual(report.systemone.summary.truncated, ["long"]);
  const sent = lastSystemoneRequest();
  assert.equal(sent.model, "ane");
  assert.deepEqual(sent.questions, judge.QUESTIONS_COMPACT);
  assert.equal(cfg.judge.model, "laya", "不写回配置");
  assert.throws(() => run(cfg, ["--preset", "nope"]), /unknown preset/);
});

// 检测语料:test/detect-corpus.jsonl 每行 {cat, want, text},want=true 表示用户是用非英文写的。
// 覆盖纯英文、引用了非英文材料的英文(en-quoted)、夹英文术语的中文、日/韩/俄等。
// 拉丁字母语系不在检测范围内(文档化的取舍),语料里不含。
test("detect 语料:每一条都要判对", () => {
  const lines = fs.readFileSync(path.join(__dirname, "detect-corpus.jsonl"), "utf8").split("\n").filter(Boolean);
  assert.ok(lines.length > 150, "语料不该被意外清空");
  const wrong = [];
  for (const line of lines) {
    const c = JSON.parse(line);
    if (detect.isNonEnglish(c.text) !== c.want) wrong.push(`[${c.cat}] want=${c.want} ${c.text.slice(0, 80)}`);
  }
  assert.deepEqual(wrong, []);
});

test("detect.isNonEnglish: 英文里引用的非英文材料不算用户写的", () => {
  assert.equal(detect.isNonEnglish('Change the label "登录" to "Sign in" on the login page.'), false);
  assert.equal(detect.isNonEnglish("Translate this into English:\n\n今天下午三点开会，请大家提前准备好材料。"), false);
  assert.equal(detect.isNonEnglish("<selection>我们的产品可以帮助用户更快地完成工作。</selection>\nMake this more concise."), false);
  assert.equal(detect.isNonEnglish("> 这个按钮点了没反应\nA user reported this. Can you reproduce it?"), false);
  assert.equal(detect.isNonEnglish("Check https://example.com/文档/安装 and tell me if the steps still work."), false);
  assert.equal(detect.isNonEnglish("Explain this Japanese comment in the code: // ここでキャッシュを更新する"), false);
});

test("detect.isNonEnglish: 夹英文术语的短中文仍然拦", () => {
  assert.equal(detect.isNonEnglish("好"), true);
  assert.equal(detect.isNonEnglish("开 PR"), true);
  assert.equal(detect.isNonEnglish("跑 scripts/ci.sh"), true);
  assert.equal(detect.isNonEnglish("把 handleRequest 的 timeout 改成 30s"), true);
  assert.equal(detect.isNonEnglish("please 帮我看看 this function 为什么报错"), true);
  // 引号里是材料,引号外是中文:还是中文
  assert.equal(detect.isNonEnglish('把 "Sign in" 改成 "Log in"'), true);
});

test("detect.detectLanguage: 优先看用户自己写的部分", () => {
  assert.equal(detect.detectLanguage('把按钮文案改成「ログイン」'), "zh");
  assert.equal(detect.detectLanguage("ログインボタンの文字を変えて"), "ja");
});

test("detect: 超长的粘贴内容也是线性时间(hook 同步挡在输入前面)", () => {
  const n = 100000;
  const inputs = [
    "Please look at this: " + "QUJDRA".repeat(n / 6), // 没有空格的 base64
    '"' + "x".repeat(n), // 没闭合的引号
    '"“「'.repeat(n / 3), // 一堆没闭合的各种引号
    "~".repeat(n), // 一长串围栏字符
    "a-".repeat(n / 2),
    "a.".repeat(n / 2),
    "帮我看看".repeat(n / 4),
  ];
  for (const text of inputs) {
    const start = Date.now();
    detect.isNonEnglish(text);
    detect.detectLanguage(text);
    const ms = Date.now() - start;
    assert.ok(ms < 2000, `${JSON.stringify(text.slice(0, 12))}… 用了 ${ms} ms`);
  }
});

// ---------------------------------------------------------------------------
// 判定调用的稳健性
// ---------------------------------------------------------------------------

function fakeClaude(dir, rejectFlag) {
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "claude");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (${rejectFlag} && args.includes("--no-session-persistence")) {
  console.error("error: unknown option '--no-session-persistence'");
  process.exit(1);
}
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
console.log('{"ok": true}');
`, { mode: 0o755 });
  return bin;
}

test("providers: claude -p 判定不存会话,在临时目录里跑;旧版 claude 不认参数就不带", () => {
  const P = require("../src/providers");
  assert.equal(P.isClaudeCommand("claude"), true);
  assert.equal(P.isClaudeCommand("/usr/local/bin/claude"), true);
  assert.equal(P.isClaudeCommand("node"), false);
  assert.equal(P.isClaudeCommand("claude-wrapper"), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ebd-fake-claude-"));
  const log = path.join(dir, "calls.jsonl");
  process.env.FAKE_CLAUDE_LOG = log;
  try {
    const bin = fakeClaude(path.join(dir, "new"), false);
    const out = P.callConnection("claude-cli", { api: "cli", command: [bin, "-p"], modelFlag: "--model" }, "haiku", "hello", 10000);
    assert.equal(out, '{"ok": true}');
    let calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(calls[0].args, ["-p", "--model", "haiku", "--no-session-persistence", "hello"]);
    assert.equal(fs.realpathSync(calls[0].cwd), fs.realpathSync(os.tmpdir()));

    fs.unlinkSync(log);
    const old = fakeClaude(path.join(dir, "old"), true);
    assert.equal(P.callConnection("claude-cli", { api: "cli", command: [old, "-p"] }, null, "hello", 10000), '{"ok": true}');
    calls = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(calls.map((c) => c.args), [["-p", "hello"]]);
  } finally {
    delete process.env.FAKE_CLAUDE_LOG;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("llm.extractJSON: JSON 前面有带花括号的话,跳过它找到真正的对象", () => {
  assert.deepEqual(llm.extractJSON('I will fill in {score} below.\n{"score": 72, "feedback": "ok"}'), { score: 72, feedback: "ok" });
  assert.deepEqual(llm.extractJSON('Empty means {} here. {"equivalent": true}'), { equivalent: true });
  assert.deepEqual(llm.extractJSON("{}"), {});
});

test("llm 复习打分: 分数规整成 0-100 的整数,没有分数算打分失败", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ebd-score-"));
  const bin = path.join(dir, "llm.js");
  const reply = (v) => {
    fs.writeFileSync(bin, `console.log(${JSON.stringify(JSON.stringify(v))});`);
    return { llm: { provider: "cli", command: ["node", bin], timeoutMs: 10000 } };
  };
  try {
    assert.equal(llm.gradeRecall(reply({ score: "85", feedback: "ok" }), "原文", "ref", "try").score, 85);
    assert.equal(llm.feynmanFeedback(reply({ score: 140 }), "原文", "ref", "expl").score, 100);
    assert.throws(() => llm.gradeRecall(reply({ feedback: "no score" }), "原文", "ref", "try"), /no score/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("judge: 开决策模型时,决策模型超时加一次 LLM 仍在 hook 预算内", () => {
  const judge = require("../src/judge");
  assert.equal(judge.judgeTimeoutMs({ judge: { timeoutMs: 60000 } }), judge.MAX_JUDGE_TIMEOUT_MS);
  assert.equal(judge.judgeTimeoutMs({ judge: {} }), config.DEFAULTS.judge.timeoutMs);
  const cfg = { llm: { timeoutMs: config.MAX_LLM_TIMEOUT_MS }, judge: { provider: "systemone", timeoutMs: 8000 } };
  const tight = judge.withinHookBudget(cfg);
  assert.equal(tight.llm.timeoutMs + judge.judgeTimeoutMs(tight), config.MAX_LLM_TIMEOUT_MS);
  assert.equal(cfg.llm.timeoutMs, config.MAX_LLM_TIMEOUT_MS); // 不改原配置
  const roomy = { llm: { timeoutMs: 20000 }, judge: { provider: "systemone", timeoutMs: 3000 } };
  assert.equal(judge.withinHookBudget(roomy), roomy);
});

test("state.setPending: 旧记录没有 attempts 字段时不会算出 NaN", () => {
  const statePath = path.join(HOME, "pending.json");
  fs.writeFileSync(statePath, JSON.stringify({ "sess-legacy": { original: "x", lang: "zh", ts: Date.now() } }));
  state.setPending("sess-legacy", "x");
  assert.equal(state.getPending("sess-legacy").attempts, 1);
  state.clearPending("sess-legacy");
});
