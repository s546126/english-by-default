// 配置与数据目录管理
const fs = require("fs");
const path = require("path");
const os = require("os");

const HOME = process.env.EBD_HOME || path.join(os.homedir(), ".english-by-default");

const DEFAULTS = {
  mode: "block", // block | warn | log
  queueSize: 1000,
  judgeThreshold: 70,
  stopwords: ["紧急", "加急", "urgent", "asap", "立刻", "马上", "线上事故", "hotfix", "incident"],
  giveupWords: ["giveup", "give up", "放弃", "算了"],
  // 拦截待重写(pending)状态下整句输入这些词:丢弃被拦的原文,不翻译不入队,
  // 让用户直接发新请求(跟 giveup 不同,giveup 会给出译文并把原文送出去)
  cancelWords: ["cancel", "取消"],
  llm: {
    provider: "cli", // cli(默认,走本机 CLI 命令) | openai | anthropic(直连 API)
    command: ["claude", "-p", "--model", "haiku"], // provider=cli 时使用
    baseUrl: null,   // provider=openai/anthropic 时的 endpoint,留空用官方默认值
    model: null,     // provider=openai/anthropic 时的模型,留空用内置默认值
    apiKey: null,      // provider=openai/anthropic 时的 key,明文存在 config.json 里
    apiKeyEnv: null,   // 优先级更高:从这个环境变量名读 key,不用把 key 写进配置文件
    // 单次 LLM 调用的超时:hook 是同步阻塞用户输入的,宁可超时 fail-open 放行,
    // 也不能让用户每条消息干等一分半。实际生效值见 effectiveTimeoutMs()(上限 MAX_LLM_TIMEOUT_MS)。
    timeoutMs: 20000
  },
  // 模型提供方(具名连接)与用途绑定,见 src/providers.js。都为空时用上面的 llm。
  // providers: { "<名字>": { api: cli|chat|responses|messages, baseUrl, apiKeyEnv, apiKey, headers, defaultModel, command, modelFlag } }
  // models:    { default, translate, judge, refine, review: { provider, model } },没绑的跟随 default(refine 先跟随 judge)
  providers: {},
  models: {},
  // 语义判定(英文重写 vs 原文)的后端。llm = 走上面的 llm 配置(默认);
  // systemone = TypeSafe /v1/systemone 协议的决策模型:Jev 云端,或本机 Ollaya
  // (baseUrl 改成 http://localhost:11435、model 改成 laya / kev / decider 等)。
  judge: {
    provider: "llm",
    baseUrl: null,     // 留空 = https://api.typesafe.ai
    model: null,       // 留空 = jev-latest
    apiKey: null,
    apiKeyEnv: null,   // 留空时回退读 TYPESAFE_API_KEY
    threshold: 0.5,    // equivalent 概率 >= 这个值才算语义一致
    hintFromLLM: true, // 第二阶段:判不一致时调 llm 生成"缺了什么"的提示(决策模型不生成文字)
    naturalFromLLM: true, // 第二阶段:地道性没过线时调 llm 给更地道的说法
    naturalThreshold: 70, // 地道性分数 >= 这个值算地道,不再给改写建议
    questions: "full", // full | compact(给 96 token 的 ANE 模型用的短问题)
    onTruncate: "fallback", // 服务端截断了输入时:fallback 改用 llm 判 | keep 照用决策模型的结果
    timeoutMs: 3000    // 超时/出错就回退到 llm 判定
  }
};

// Claude Code 的 UserPromptSubmit hook 超时(秒),hooks/hooks.json 和
// `ebd install claude-code` 写入的设置都必须用这个值。hook 一次最多串行
// 一个 LLM 调用(translate 或 judgeEquivalence),所以单次 LLM 超时必须
// 明显小于它:否则 hook 先被 Claude Code 杀掉,代码自己的 fail-open 分支
// (clearPending/enqueue)跑不到,旧 pending 会留在磁盘上拦下一条无关 prompt。
// 开了 systemone 判官时,最坏是 judge.timeoutMs(3s)+ 一次 LLM,仍在预算内。
const HOOK_TIMEOUT_SEC = 60;
// 留 10s 余量给 node 启动、文件锁和读写队列。
const MAX_LLM_TIMEOUT_MS = HOOK_TIMEOUT_SEC * 1000 - 10000;
// 旧版本的默认值。旧 saveConfig 会把整份合并后的配置(含这个默认值)写进
// config.json,升级用户的配置里因此"钉死"了 90000;它不是用户主动设的,
// 读取时视为未设置,改用当前默认值。
const LEGACY_DEFAULT_TIMEOUT_MS = 90000;

function effectiveTimeoutMs(saved) {
  const n = Number(saved);
  if (!Number.isFinite(n) || n <= 0 || n === LEGACY_DEFAULT_TIMEOUT_MS) return DEFAULTS.llm.timeoutMs;
  return Math.min(n, MAX_LLM_TIMEOUT_MS);
}

// 每个进程只 mkdir 一次:hook 每条 prompt 都会走 loadConfig/getPending,
// 没必要每次读写都重复一次系统调用。
let homeReady = false;
function ensureHome() {
  if (homeReady) return;
  fs.mkdirSync(HOME, { recursive: true });
  homeReady = true;
}

// 清理陈旧锁:直接 unlink 有竞态 —— 两个进程同时判定"陈旧",A 删掉旧锁后
// C 立刻建了新锁,B 再 unlink 就把 C 的新锁误删了。改成先 rename 到唯一名:
// rename 是原子的,同一个锁文件只有一个进程能 rename 成功(其余拿到 ENOENT)。
// rename 到手后再确认一次它确实陈旧;如果抢到的其实是别人刚建的新锁,
// 用 link(目标存在时失败,不会覆盖)尽量还原回去。
function breakStaleLock(lockPath) {
  const grabbed = `${lockPath}.stale.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  fs.renameSync(lockPath, grabbed);
  try {
    if (Date.now() - fs.statSync(grabbed).mtimeMs <= 10000) {
      try { fs.linkSync(grabbed, lockPath); } catch (_) { /* 已有新锁,不覆盖 */ }
    }
  } finally {
    try { fs.unlinkSync(grabbed); } catch (_) {}
  }
}

// 跨进程文件锁:用独占创建(wx)的锁文件当互斥量,避免多个 ebd/hook 进程
// 并发 读-改-写 同一个 JSON(L) 文件时互相覆盖、丢数据。
// 忙等用 Atomics.wait 同步阻塞,不引入定时器/依赖。
function withLock(lockPath, fn) {
  const start = Date.now();
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx");
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // 锁文件存在太久,大概率是持有者进程崩溃遗留的,强行清理避免死锁
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > 10000) breakStaleLock(lockPath);
      } catch (_) { /* 可能刚好被别的进程释放/抢先清理,忽略 */ }
      if (Date.now() - start > 5000) throw new Error("lock timeout: " + lockPath);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
    try { fs.unlinkSync(lockPath); } catch (_) {}
  }
}

function configPath() {
  return path.join(HOME, "config.json");
}

function loadConfig() {
  ensureHome();
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(configPath(), "utf8"));
  } catch (_) { /* 首次运行,用默认值 */ }
  const merged = { ...DEFAULTS, ...cfg };
  merged.llm = { ...DEFAULTS.llm, ...(cfg.llm || {}) };
  merged.llm.timeoutMs = effectiveTimeoutMs(merged.llm.timeoutMs);
  merged.judge = { ...DEFAULTS.judge, ...(cfg.judge || {}) };
  merged.providers = { ...(cfg.providers || {}) };
  merged.models = { ...(cfg.models || {}) };
  return merged;
}

// loadConfig 读不懂 config.json 时会退回默认值。这时再保存,就会用默认值盖掉
// 用户的 providers / key / 紧急词,所以文件读不了或不是合法 JSON 时拒绝写入。
function assertConfigReadable(p) {
  let raw;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  if (!raw.trim()) return; // 空文件没有可丢的内容
  try {
    JSON.parse(raw);
  } catch (_) {
    throw new Error(`${p} 不是合法 JSON,为避免覆盖你的设置,没有写入。请先修好这个文件。`);
  }
}

// config.json 可能含明文 apiKey:只给属主读写。writeFileSync 的 mode 只在
// 新建文件时生效,所以每次都写新的临时文件再改名,旧版本留下的 0644 也会收紧。
// 改名是原子的:hook 每条输入都会读这个文件,只会读到旧的或新的完整内容,
// 写到一半失败时原文件也还在。
function saveConfig(cfg) {
  ensureHome();
  const p = configPath();
  assertConfigReadable(p);
  // 等于默认值的超时不落盘:否则以后再调默认值,已保存过配置的用户又会被
  // 旧默认值钉住(90000 → 20000 就踩过这个坑)。
  const out = { ...cfg };
  if (out.llm && out.llm.timeoutMs === DEFAULTS.llm.timeoutMs) {
    out.llm = { ...out.llm };
    delete out.llm.timeoutMs;
  }
  let target = p;
  try {
    target = fs.realpathSync(p); // 是符号链接时更新它指向的文件,不替换链接本身
    fs.accessSync(target, fs.constants.W_OK); // 改名不看文件权限,只读的配置要自己拦下
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* 可能还没建出来 */ }
    throw e;
  }
}

module.exports = {
  HOME, DEFAULTS, HOOK_TIMEOUT_SEC, MAX_LLM_TIMEOUT_MS, LEGACY_DEFAULT_TIMEOUT_MS,
  loadConfig, saveConfig, ensureHome, withLock, breakStaleLock
};
