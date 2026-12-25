#!/usr/bin/env node
// ebd — English by Default CLI
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const { HOME, HOOK_TIMEOUT_SEC, loadConfig, saveConfig } = require("../src/config");
const { isNonEnglish, hasStopword, isGiveup } = require("../src/detect");
const { translate, roundScores } = require("../src/llm");
const { judgeRewrite, DEFAULT_BASE_URL, DEFAULT_MODEL, JUDGE_PRESETS } = require("../src/judge");
const { appendTurn } = require("../src/turns");
const { judgePassed, scoresText } = require("../src/gate");
const { createRl, StdinClosed, askQuestion } = require("../src/tty");
const { loadQueue, enqueue, dueEntries, averageOf } = require("../src/queue");
const reviewMod = require("../src/review");
const webMod = require("../src/web");
const slash = require("../src/slash-command");

const HOOK_PATH = path.join(__dirname, "..", "hooks", "claude-code-hook.js");

const HELP = `ebd — English by Default

拦截/记录发给 AI CLI 的非英文输入,强制(或提醒)用英文表达,并把中英对照攒起来复习。

用法:
  ebd mode [block|warn|log]     查看/切换强度: 阻断 | 提示 | 放过并记录
  ebd install claude-code       安装 Claude Code hook 和 /english-by-default、/ebd 命令
  ebd uninstall claude-code     卸载 hook 和命令
  ebd x <tool> [args...]        包装其他 CLI (codex/grok/...),非英文参数先过闸门
  ebd gate "<text>"             脚本用:输出英文版并记录

  ebd web [port]                启动本地仪表盘 (默认端口 4173,仅监听 127.0.0.1)
  ebd list [n]                  最近 n 条对照 (默认 10)
  ebd stats                     队列/复习统计
  ebd quiz [n]                  随机抽查 n 条 (默认 5)
  ebd review                    艾宾浩斯复习 (只复习到期条目)
  ebd feynman                   费曼学习法:用简单英语讲给初学者听
  ebd eval [--judge llm,systemone] [--preset P] [--model M] [--questions full|compact] [--lang zh] [--limit n] [--json]
                                 用标注用例评测语义判官: 准确率 / 误放行 / 误拦截 / 延迟

  ebd stopwords list|add <w>|rm <w>   紧急词管理 (命中即跳过阻断)
  ebd provider                  查看模型提供方和各用途用的模型
  ebd provider presets          内置预设: claude-cli / cliproxyapi / openai / anthropic / openrouter / deepseek / ollama
  ebd provider add <名字> --preset <预设> [--model M] [--key-env NAME]
  ebd provider add <名字> --api chat|responses|messages|cli --base-url URL [--key-env NAME] [--header 'K: V'] [--model M]
  ebd provider models <名字> [--save]   拉取模型列表        ebd provider test <名字> [--model M]   连通测试
  ebd provider rm <名字> [--force]
  ebd model [<用途> <提供方> [模型] | <用途> --follow]
                                 用途: default / translate / judge / refine / review,没设的跟随 default
  ebd judge [llm|systemone] [--preset P] [--base-url URL] [--model M] [--key-env NAME] [--threshold P]
            [--questions full|compact] [--on-truncate fallback|keep] [--timeout-ms N]
                                 查看/配置语义判官 (默认 llm;systemone = 决策模型: Jev / Ollaya / laya-coreml / ANE)
  ebd judge presets             快速判官预设: jev / ollaya / laya-coreml / laya-coreml-ane
  ebd config                    打印配置路径与内容 (key 会打码)
`;

function maskKey(k) {
  if (!k) return null;
  if (k.length <= 8) return "*".repeat(k.length);
  return k.slice(0, 4) + "…" + k.slice(-4);
}

// 打印配置前打码敏感字段,避免 ebd config 把明文 key 甩到终端历史/日志里
function redactConfig(cfg) {
  const copy = JSON.parse(JSON.stringify(cfg));
  if (copy.llm) copy.llm.apiKey = maskKey(copy.llm.apiKey);
  if (copy.judge) copy.judge.apiKey = maskKey(copy.judge.apiKey);
  for (const conn of Object.values(copy.providers || {})) {
    if (conn.apiKey) conn.apiKey = maskKey(conn.apiKey);
    if (conn.headers) for (const k of Object.keys(conn.headers)) conn.headers[k] = "***";
  }
  return copy;
}

function claudeSettingsPath() {
  return path.join(os.homedir(), ".claude", "settings.json");
}

function claudeCommandsDir() {
  return path.join(os.homedir(), ".claude", "commands");
}

function installCommands() {
  const { written, skipped } = slash.installCommands(claudeCommandsDir());
  if (written.length) console.log(`✅ 已安装命令 ${written.map((n) => "/" + n).join("、")}`);
  for (const p of skipped) console.log(`⚠️ ${p} 已存在且不是 ebd 写的,没有覆盖。`);
}

function uninstallCommands() {
  const removed = slash.uninstallCommands(claudeCommandsDir());
  if (removed.length) console.log(`✅ 已移除命令 ${removed.map((n) => "/" + n).join("、")}`);
}

function installClaudeCode() {
  const p = claudeSettingsPath();
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") {
      // 文件存在但不是合法 JSON:不能当成"没有就新建",否则下面的写入
      // 会用 {} 覆盖掉用户已有的 permissions/mcpServers/env/其他 hooks。
      console.error(`❌ ${p} 已存在但不是合法 JSON,为避免覆盖你其他的设置,已中止安装。请先手动修好这个文件里的 JSON 语法。`);
      process.exit(1);
    }
    // ENOENT:文件真的不存在,用空对象新建
  }
  settings.hooks = settings.hooks || {};
  const list = settings.hooks.UserPromptSubmit = settings.hooks.UserPromptSubmit || [];
  const already = JSON.stringify(list).includes("english-by-default") || JSON.stringify(list).includes(HOOK_PATH);
  if (already) {
    // 旧版本只装了 hook:重新运行 install 时把命令补上
    console.log("hook 已安装过,跳过。");
    return installCommands();
  }
  list.push({ hooks: [{ type: "command", command: `node "${HOOK_PATH}"`, timeout: HOOK_TIMEOUT_SEC }] });
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(settings, null, 2) + "\n");
  console.log(`✅ 已写入 ${p}\n重启 Claude Code 会话后生效。当前模式: ${loadConfig().mode}`);
  installCommands();
}

function uninstallClaudeCode() {
  uninstallCommands(); // settings.json 缺失或没有 hook 时也要清掉命令
  const p = claudeSettingsPath();
  let settings;
  try { settings = JSON.parse(fs.readFileSync(p, "utf8")); } catch (_) { return console.log("settings.json 不存在。"); }
  const list = settings.hooks && settings.hooks.UserPromptSubmit;
  if (!list) return console.log("未安装。");
  // 只删自己的那一条:用户可能把别的 hook 放在同一组里
  const isOurs = (h) => JSON.stringify(h).includes("english-by-default") || JSON.stringify(h).includes(HOOK_PATH);
  settings.hooks.UserPromptSubmit = list.flatMap((group) => {
    if (!isOurs(group) || !Array.isArray(group.hooks)) return [group];
    const hooks = group.hooks.filter((h) => !isOurs(h));
    return hooks.length ? [{ ...group, hooks }] : [];
  });
  fs.writeFileSync(p, JSON.stringify(settings, null, 2) + "\n");
  console.log("✅ 已移除 hook。");
}

// 终端交互闸门:给 ebd x 用
async function gateInteractive(cfg, original) {
  if (hasStopword(original, cfg.stopwords)) {
    enqueue(cfg, { original, english: null, mode: "stopword", skipped: true, source: "wrapper" });
    console.log("⚡ 命中紧急词,原样放行(已记录)。");
    return original;
  }
  if (cfg.mode !== "block") {
    // fail-open:LLM 挂了/超时/命令不存在 也不能让 ebd x 直接崩溃、
    // 连被包装的工具都没跑起来(参照 gate.js 的 catch 逻辑)。
    let english = null;
    try {
      english = translate(cfg, original);
    } catch (_) { /* 翻译失败不挡路,原样放行 */ }
    enqueue(cfg, { original, english, mode: cfg.mode, source: "wrapper" });
    if (cfg.mode === "warn") {
      console.log(english ? `⚠️ 非英文输入,已自动转英文: ${english}` : "⚠️ 非英文输入,翻译失败,已原样放行。");
    }
    return english || original;
  }
  const rl = createRl();
  const rounds = [];
  try {
    console.log(`🛡 非英文输入被拦截:「${original}」`);
    console.log("请用英文重写 (输入 giveup 放弃并获得英文表达):");
    for (;;) {
      const attempt = (await askQuestion(rl, "English > ")).trim();
      if (!attempt) continue;
      if (isGiveup(attempt, cfg.giveupWords)) {
        let english = null;
        try {
          english = translate(cfg, original);
        } catch (_) { /* fail-open */ }
        enqueue(cfg, { original, english, mode: "giveup", source: "wrapper", rounds });
        console.log(english ? `🏳 英文表达: ${english}` : "🏳 翻译失败,已放行原文。");
        return english || original;
      }
      if (isNonEnglish(attempt)) { console.log("还是非英文,再来。"); continue; }
      let v;
      try {
        v = judgeRewrite(cfg, original, attempt);
      } catch (_) {
        // LLM 挂了不挡路
        enqueue(cfg, { original, english: attempt, mode: "unverified", source: "wrapper", rounds });
        console.log("判定服务异常,fail-open 放行。");
        return attempt;
      }
      // 每一轮都评两个分:准确性 + 地道性
      const scores = roundScores(v);
      rounds.push({ text: attempt.slice(0, 500), accuracy: scores.accuracy, naturalScore: scores.naturalScore, ts: Date.now() });
      const line = scoresText("zh", scores);
      const passed = judgePassed(cfg, v);
      appendTurn({ original, text: attempt, passed, ...scores, hint: v.hint, via: v.via, stage2: v.stage2, source: "wrapper" });
      if (passed) {
        enqueue(cfg, { original, english: attempt, mode: "rewrite", source: "wrapper", ...scores, rounds });
        console.log(`✅ 语义一致 (${line})。`);
        if (scores.natural === false && scores.naturalHint) console.log(`💡 更地道的说法: ${scores.naturalHint}`);
        return attempt;
      }
      console.log(`❌ 不一致 (${line})。提示: ${v.hint || "再想想"}`);
    }
  } finally {
    rl.close();
  }
}

// 只有自然语言参数才进关卡:已存在的文件/目录、flag(-x / --opt=值)和
// 路径形态的参数(./ ../ / ~/ 开头)即便含中文文件名也原样透传 ——
// 否则 `ebd x codex ./报告.md` 会把文件名"翻译"成英文,目标命令找不到文件。
function shouldGateArg(a) {
  if (/^(-|\.\/|\.\.\/|\/|~\/)/.test(a)) return false;
  try {
    if (fs.existsSync(a)) return false;
  } catch (_) { /* 非法路径字符等,按普通文本处理 */ }
  return isNonEnglish(a);
}

async function cmdX(cfg, argv) {
  if (!argv.length) return console.log("用法: ebd x <tool> [args...]");
  const out = [];
  try {
    for (const a of argv) {
      out.push(shouldGateArg(a) ? await gateInteractive(cfg, a) : a);
    }
  } catch (e) {
    if (!(e instanceof StdinClosed)) throw e;
    console.error("ebd: 输入流已关闭,无法完成英文重写确认,已取消执行。");
    process.exit(1);
  }
  const res = spawnSync(out[0], out.slice(1), { stdio: "inherit" });
  // res.status 在"进程根本没启动成功"(如命令拼错/不存在,ENOENT)或
  // "被信号杀掉"时都是 null,不能用 `res.status || 0` 一律当成功退出。
  if (res.error) {
    console.error(`ebd: 无法启动 "${out[0]}": ${res.error.message}`);
    process.exit(1);
  }
  if (res.signal) {
    console.error(`ebd: "${out[0]}" 被信号终止: ${res.signal}`);
    process.exit(1);
  }
  process.exit(res.status === null ? 0 : res.status);
}

function fmtDate(ts) {
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
}

function cmdList(n) {
  const entries = loadQueue().slice(-n);
  if (!entries.length) return console.log("队列为空。");
  for (const e of entries) {
    console.log(`\n[${fmtDate(e.ts)}] (${e.mode}${e.skipped ? ",紧急放行" : ""})`);
    console.log("  原文: " + e.original.slice(0, 200));
    console.log("  英文: " + (e.english ? e.english.slice(0, 200) : "(未翻译)"));
  }
}

function cmdStats() {
  const cfg = loadConfig();
  const entries = loadQueue();
  const due = dueEntries(entries);
  const scored = entries.filter((e) => e.lastScore !== null);
  const avg = scored.length ? Math.round(scored.reduce((s, e) => s + e.lastScore, 0) / scored.length) : "-";
  const nextTs = entries.length ? Math.min(...entries.map((e) => e.nextReview)) : null;
  console.log(`模式: ${cfg.mode}  队列: ${entries.length}/${cfg.queueSize}  数据目录: ${HOME}`);
  console.log(`到期待复习: ${due.length}  复习平均分: ${avg}  紧急放行未翻译: ${entries.filter((e) => e.skipped && !e.english).length}`);
  const acc = averageOf(entries, "accuracy");
  const nat = averageOf(entries, "naturalScore");
  console.log(`英文重写均分: 准确性 ${acc === null ? "-" : acc}  地道性 ${nat === null ? "-" : nat}`);
  if (nextTs) console.log(`最近一次复习到期: ${fmtDate(nextTs)}`);
}

const MODES = ["block", "warn", "log"];

function setMode(cfg, mode) {
  cfg.mode = mode;
  saveConfig(cfg);
}

function modeLine(cfg) {
  return `当前模式: ${cfg.mode} (block=阻断 warn=提示 log=放过并记录)`;
}

// /english-by-default 的后端。参数从 stdin 读,用户输入不会经过 shell 解析。
// 处理得了的错误也以 0 退出:非 0 会让 Claude Code 中止整条命令,用户只看到一段 shell 报错。
function cmdSlash(cfg) {
  const arg = fs.readFileSync(0, "utf8").trim();
  if (!arg) {
    console.log(modeLine(cfg));
    return console.log("切换: /english-by-default block | warn | log    查看统计: /english-by-default status");
  }
  if (arg === "status") return cmdStats();
  if (!MODES.includes(arg)) {
    return console.log(`❌ 无效参数 "${arg.slice(0, 80)}"。可用: block | warn | log | status。配置没有改动,当前模式仍是 ${cfg.mode}。`);
  }
  try {
    setMode(cfg, arg);
  } catch (e) {
    return console.log(`❌ 切换失败: ${e.message}`);
  }
  console.log(modeLine(cfg) + "\n已保存,下一条输入起生效。");
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const cfg = loadConfig();
  switch (cmd) {
    case "mode":
      if (rest[0]) {
        if (!MODES.includes(rest[0])) return console.log("模式只能是 block | warn | log");
        setMode(cfg, rest[0]);
      }
      console.log(modeLine(cfg));
      break;
    case "slash":
      cmdSlash(cfg);
      break;
    case "install":
      if (rest[0] === "claude-code") installClaudeCode();
      else console.log("目前支持: ebd install claude-code。其他 CLI 用 ebd x <tool> 包装。");
      break;
    case "uninstall":
      if (rest[0] === "claude-code") uninstallClaudeCode();
      else console.log("用法: ebd uninstall claude-code");
      break;
    case "x":
      await cmdX(cfg, rest);
      break;
    case "gate": {
      const text = rest.join(" ");
      if (!text) return console.log('用法: ebd gate "<text>"');
      if (!isNonEnglish(text)) return console.log(text);
      // fail-open:翻译服务挂了也要给下游脚本一个可用的输出,而不是直接崩溃
      let english = null;
      try {
        english = translate(cfg, text);
      } catch (_) { /* 翻译失败,原样输出 */ }
      enqueue(cfg, { original: text, english, mode: "gate", source: "gate" });
      console.log(english || text);
      break;
    }
    case "web": {
      const port = parseInt(rest[0], 10) || 4173;
      webMod.startServer(cfg, port);
      break;
    }
    case "list":
      cmdList(parseInt(rest[0], 10) || 10);
      break;
    case "stats":
    case "status":
      cmdStats();
      break;
    case "quiz":
      await reviewMod.quiz(cfg, parseInt(rest[0], 10) || 5);
      break;
    case "review":
      await reviewMod.review(cfg);
      break;
    case "feynman":
      await reviewMod.feynman(cfg);
      break;
    case "eval":
      require("../src/eval").run(cfg, rest);
      break;
    case "stopwords": {
      const [sub, ...words] = rest;
      if (sub === "add" && words.length) {
        cfg.stopwords.push(...words.filter((w) => !cfg.stopwords.includes(w)));
        saveConfig(cfg);
      } else if ((sub === "rm" || sub === "remove") && words.length) {
        cfg.stopwords = cfg.stopwords.filter((w) => !words.includes(w));
        saveConfig(cfg);
      }
      console.log("紧急词: " + cfg.stopwords.join(", "));
      break;
    }
    case "provider":
    case "model": {
      const pc = require("../src/provider-cli");
      // 旧写法 ebd provider cli|openai|anthropic [...] 继续改旧版 llm 配置
      if (!(cmd === "provider" && pc.LEGACY.includes(rest[0]))) {
        try {
          const r = cmd === "provider" ? pc.cmdProvider(cfg, rest) : pc.cmdModel(cfg, rest);
          if (r.changed) saveConfig(cfg);
          console.log(r.lines.join("\n"));
        } catch (e) {
          console.log(`❌ ${e.message}`);
          process.exitCode = 1;
        }
        break;
      }
      const [name, ...flags] = rest;
      if (cfg.models && cfg.models.default && cfg.models.default.provider) {
        console.log(`⚠️ 这是旧版 llm 配置;models.default 已绑定到 ${cfg.models.default.provider},旧配置只在所有用途都没绑定时才生效。用 ebd model 查看/修改。`);
      }
      let changed = false;
      if (name) { cfg.llm.provider = name; changed = true; }
      for (let i = 0; i < flags.length; i++) {
        const val = flags[i + 1];
        if (flags[i] === "--key") { cfg.llm.apiKey = val; i++; changed = true; }
        else if (flags[i] === "--key-env") { cfg.llm.apiKeyEnv = val; i++; changed = true; }
        else if (flags[i] === "--base-url") { cfg.llm.baseUrl = val; i++; changed = true; }
        else if (flags[i] === "--model") { cfg.llm.model = val; i++; changed = true; }
      }
      if (changed) saveConfig(cfg);
      if (flags.includes("--key")) {
        console.log("⚠️ --key 会把明文 key 写进 config.json(已设为仅本人可读 0600)。更推荐用 --key-env <环境变量名>,只在配置里记变量名。");
      }
      console.log(`provider: ${cfg.llm.provider}`);
      if (cfg.llm.provider === "cli") {
        console.log(`  command: ${cfg.llm.command.join(" ")}`);
      } else {
        console.log(`  baseUrl: ${cfg.llm.baseUrl || "(provider 默认)"}`);
        console.log(`  model: ${cfg.llm.model || "(内置默认)"}`);
        console.log(`  apiKey: ${cfg.llm.apiKeyEnv ? "读环境变量 " + cfg.llm.apiKeyEnv : (maskKey(cfg.llm.apiKey) || "(未设置,回退到标准环境变量)")}`);
      }
      break;
    }
    case "judge": {
      const [name, ...flags] = rest;
      if (name === "presets") {
        console.log("快速判官预设(ebd judge systemone --preset <名字>):");
        for (const [k, v] of Object.entries(JUDGE_PRESETS)) {
          console.log(`  ${k.padEnd(16)} ${v.baseUrl}  model=${v.model}  questions=${v.questions}  timeout=${v.timeoutMs}ms`);
          console.log(`  ${"".padEnd(16)} ${v.note}`);
        }
        break;
      }
      if (name && !["llm", "systemone"].includes(name)) {
        console.log("judge 只能是 llm | systemone | presets");
        break;
      }
      const j = cfg.judge;
      let changed = false;
      if (name) { j.provider = name; changed = true; }
      for (let i = 0; i < flags.length; i++) {
        const val = flags[i + 1];
        if (flags[i] === "--preset") {
          const p = JUDGE_PRESETS[val];
          if (!p) { console.log(`没有预设 ${val}。可用: ${Object.keys(JUDGE_PRESETS).join(", ")}`); return; }
          Object.assign(j, { baseUrl: p.baseUrl, model: p.model, questions: p.questions, timeoutMs: p.timeoutMs });
          i++; changed = true;
        }
        else if (flags[i] === "--questions") {
          if (!["full", "compact"].includes(val)) { console.log("--questions 只能是 full | compact"); return; }
          j.questions = val; i++; changed = true;
        }
        else if (flags[i] === "--on-truncate") {
          if (!["fallback", "keep"].includes(val)) { console.log("--on-truncate 只能是 fallback | keep"); return; }
          j.onTruncate = val; i++; changed = true;
        }
        else if (flags[i] === "--timeout-ms") {
          const n = parseInt(val, 10);
          if (!(n > 0)) { console.log("--timeout-ms 要是正整数"); return; }
          j.timeoutMs = n; i++; changed = true;
        }
        else if (flags[i] === "--key") { j.apiKey = val; i++; changed = true; }
        else if (flags[i] === "--key-env") { j.apiKeyEnv = val; i++; changed = true; }
        else if (flags[i] === "--base-url") { j.baseUrl = val; i++; changed = true; }
        else if (flags[i] === "--model") { j.model = val; i++; changed = true; }
        else if (flags[i] === "--threshold") {
          const p = parseFloat(val);
          if (!(p > 0 && p < 1)) { console.log("--threshold 要在 0 到 1 之间"); return; }
          j.threshold = p; i++; changed = true;
        }
      }
      if (changed) saveConfig(cfg);
      console.log(`judge: ${j.provider}`);
      if (j.provider === "systemone") {
        console.log(`  baseUrl: ${j.baseUrl || DEFAULT_BASE_URL + " (Jev 云端)"}`);
        console.log(`  model: ${j.model || DEFAULT_MODEL}`);
        console.log(`  threshold: ${j.threshold}  timeoutMs: ${j.timeoutMs}  questions: ${j.questions}  onTruncate: ${j.onTruncate}`);
        console.log(`  apiKey: ${j.apiKeyEnv ? "读环境变量 " + j.apiKeyEnv : (maskKey(j.apiKey) || "(未设置,回退到 TYPESAFE_API_KEY)")}`);
        console.log("  出错/超时自动回退 llm 判定。先用 `ebd eval --judge llm,systemone` 对比再启用。");
      }
      break;
    }
    case "config":
      console.log(path.join(HOME, "config.json"));
      console.log(JSON.stringify(redactConfig(cfg), null, 2));
      break;
    default:
      console.log(HELP);
  }
}

// 被 require(单测)时只导出纯函数,不跑 CLI
if (require.main === module) {
  main().catch((e) => {
    console.error("ebd error: " + e.message);
    process.exit(1);
  });
}

module.exports = { shouldGateArg };
