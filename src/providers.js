// 模型提供方与用途绑定(参考 Persona 的 Model Providers / Model Settings):
//
//   providers: 具名连接,每个定好走哪种协议
//     cli       本机命令(claude -p 等),prompt 作为最后一个参数
//     chat      OpenAI Chat Completions(OpenAI、CLIProxyAPI、OpenRouter、Ollama、DeepSeek…)
//     responses OpenAI Responses
//     messages  Anthropic Messages(Anthropic 官方或兼容网关)
//     acp       Agent Client Protocol 的 agent(Antigravity 的 `agy acp` 等),见 runners/acp.js
//     cursor-sdk Cursor Agent SDK(@cursor/sdk),见 runners/cursor-sdk.mjs
//   models: 每个用途绑一个 { provider, model };没绑的跟随上一级,最后跟随 default,
//     连 default 也没设就用旧版的 llm 配置(老用户零改动)。
//
// CLIProxyAPI 这类本机网关把 Gemini CLI / Codex / Claude Code 等订阅包成上面
// 几种标准协议,所以它就是一个 baseUrl 指向本机的 chat / responses / messages 连接。
const { spawnSync } = require("child_process");
const { curlPostJSON, curlGetJSON } = require("./http");

const APIS = ["cli", "chat", "responses", "messages", "acp", "cursor-sdk"];

// 用途:translate 翻译 / judge 语义判定和两个分数 / refine 第二阶段提示和更地道的说法 /
// review 复习打分和费曼反馈。refine 默认跟随 judge(同一个判官写的提示最贴合它的判定)。
const PURPOSES = ["translate", "judge", "refine", "review"];
const FOLLOWS = { refine: "judge" };

const PRESETS = {
  "claude-cli": { api: "cli", command: ["claude", "-p"], modelFlag: "--model", defaultModel: "haiku",
    note: "本机 Claude Code(claude -p),用你已登录的账号" },
  cliproxyapi: { api: "chat", baseUrl: "http://127.0.0.1:8317/v1", apiKeyEnv: "CLIPROXY_API_KEY",
    note: "CLIProxyAPI 本机网关(默认端口 8317),key 是它 config.yaml 里 api-keys 中的一个;Claude 模型也可以用 --api messages --base-url http://127.0.0.1:8317" },
  openai: { api: "chat", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", defaultModel: "gpt-4o-mini" },
  anthropic: { api: "messages", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", defaultModel: "claude-haiku-4-5-20251001" },
  openrouter: { api: "chat", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
  deepseek: { api: "chat", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY", defaultModel: "deepseek-chat" },
  antigravity: { api: "acp", command: ["agy", "acp"],
    note: "Antigravity CLI 的 ACP 服务(agy acp),用 agy 已登录的账号;没登录先跑 agy acp --login。冷启动较慢,适合翻译/复习等不卡输入的用途" },
  cursor: { api: "cursor-sdk", apiKeyEnv: "CURSOR_API_KEY",
    note: "Cursor Agent SDK(需 npm install -g @cursor/sdk,Node >= 22.13);只给文字、不给工具,碰不到本机文件。模型必填,ebd provider models 列出可用的" },
  ollama: { api: "chat", baseUrl: "http://127.0.0.1:11434/v1", note: "本机 Ollama 的 OpenAI 兼容接口,不需要 key" }
};

// 旧版 llm 配置(provider=cli|openai|anthropic)换算成一个连接
function legacyConnection(llm) {
  const p = llm.provider || "cli";
  if (p === "openai") {
    return { api: "chat", baseUrl: llm.baseUrl || PRESETS.openai.baseUrl, apiKey: llm.apiKey, apiKeyEnv: llm.apiKeyEnv,
      fallbackKeyEnv: "OPENAI_API_KEY", defaultModel: PRESETS.openai.defaultModel };
  }
  if (p === "anthropic") {
    return { api: "messages", baseUrl: llm.baseUrl || PRESETS.anthropic.baseUrl, apiKey: llm.apiKey, apiKeyEnv: llm.apiKeyEnv,
      fallbackKeyEnv: "ANTHROPIC_API_KEY", defaultModel: PRESETS.anthropic.defaultModel };
  }
  return { api: "cli", command: llm.command };
}

// key 优先级:apiKeyEnv 指定的环境变量 > apiKey 明文 > fallbackKeyEnv(旧版的标准环境变量)
function connectionKey(conn) {
  if (conn.apiKeyEnv && process.env[conn.apiKeyEnv]) return process.env[conn.apiKeyEnv];
  if (conn.apiKey) return conn.apiKey;
  if (conn.fallbackKeyEnv && process.env[conn.fallbackKeyEnv]) return process.env[conn.fallbackKeyEnv];
  return null;
}

// 某个用途最终落在哪:{ name, conn, model, via }。via 说明它是自己绑的还是跟随来的。
function resolveTarget(cfg, purpose) {
  const models = cfg.models || {};
  const chain = [];
  for (let p = purpose; p; p = FOLLOWS[p]) chain.push(p);
  chain.push("default");
  for (const key of chain) {
    const b = models[key];
    if (!b || !b.provider) continue;
    const conn = (cfg.providers || {})[b.provider];
    // 显式选了却找不到:报错,不悄悄换成别的提供方(调用方会 fail-open)
    if (!conn) throw new Error(`model provider "${b.provider}" (models.${key}) not found; see \`ebd provider\``);
    return { name: b.provider, conn, model: b.model || conn.defaultModel || null, via: key };
  }
  const llm = cfg.llm || {};
  const conn = legacyConnection(llm);
  return { name: `llm(${llm.provider || "cli"})`, conn, model: llm.model || conn.defaultModel || null, via: "llm" };
}

function headersFor(conn, key) {
  const h = {};
  if (key) {
    if (conn.api === "messages" && conn.auth !== "bearer") h["x-api-key"] = key;
    else h.Authorization = `Bearer ${key}`;
  }
  if (conn.api === "messages") h["anthropic-version"] = "2023-06-01";
  return { ...h, ...(conn.headers || {}) };
}

// Messages 的地址按 Anthropic 习惯存不带 /v1 的根地址;用户贴了带 /v1 的也认
function messagesRoot(baseUrl) {
  return String(baseUrl || "").replace(/\/+$/, "").replace(/\/v1$/, "");
}

function trimBase(baseUrl) {
  return String(baseUrl || "").replace(/\/+$/, "");
}

// 纯函数,方便单测
function extractChatContent(json) {
  const content = json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (typeof content !== "string") throw new Error("unexpected OpenAI response shape: " + JSON.stringify(json).slice(0, 300));
  return content.trim();
}

function extractMessagesContent(json) {
  const parts = Array.isArray(json && json.content) ? json.content.filter(c => c && c.type !== "thinking" && typeof c.text === "string") : [];
  if (parts.length === 0) throw new Error("unexpected Anthropic response shape: " + JSON.stringify(json).slice(0, 300));
  return parts.map(c => c.text).join("").trim();
}

function extractResponsesContent(json) {
  if (json && typeof json.output_text === "string") return json.output_text.trim();
  const texts = [];
  for (const item of (json && json.output) || []) {
    for (const c of (item && item.content) || []) {
      if (c && c.type === "output_text" && typeof c.text === "string") texts.push(c.text);
    }
  }
  if (texts.length === 0) throw new Error("unexpected Responses shape: " + JSON.stringify(json).slice(0, 300));
  return texts.join("").trim();
}

function requireModel(name, model) {
  if (!model) throw new Error(`no model for provider "${name}": set one with \`ebd model <purpose> ${name} <model>\` or --model when adding it`);
  return model;
}

function callConnection(name, conn, model, prompt, timeoutMs) {
  if (conn.api === "cli") {
    const cmd = conn.command || ["claude", "-p"];
    const args = cmd.slice(1);
    if (model && conn.modelFlag && !args.includes(conn.modelFlag)) args.push(conn.modelFlag, model);
    const res = spawnSync(cmd[0], [...args, prompt], {
      encoding: "utf8",
      timeout: timeoutMs,
      env: { ...process.env, EBD_INTERNAL: "1" }, // 防止嵌套触发自身 hook
      maxBuffer: 10 * 1024 * 1024
    });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`llm exited ${res.status}: ${(res.stderr || "").slice(0, 500)}`);
    return (res.stdout || "").trim();
  }

  if (conn.api === "acp" || conn.api === "cursor-sdk") {
    return runRunner(name, conn, { mode: "prompt", model, prompt }, timeoutMs).text;
  }

  const key = connectionKey(conn);
  const headers = headersFor(conn, key);
  const m = requireModel(name, model);
  if (conn.api === "chat") {
    const json = curlPostJSON(`${trimBase(conn.baseUrl)}/chat/completions`, headers,
      { model: m, messages: [{ role: "user", content: prompt }], temperature: 0 }, timeoutMs);
    return extractChatContent(json);
  }
  if (conn.api === "responses") {
    const json = curlPostJSON(`${trimBase(conn.baseUrl)}/responses`, headers, { model: m, input: prompt }, timeoutMs);
    return extractResponsesContent(json);
  }
  if (conn.api === "messages") {
    const json = curlPostJSON(`${messagesRoot(conn.baseUrl)}/v1/messages`, headers,
      { model: m, max_tokens: 1024, messages: [{ role: "user", content: prompt }] }, timeoutMs);
    return extractMessagesContent(json);
  }
  throw new Error(`provider "${name}" has unknown api "${conn.api}" (one of ${APIS.join(", ")})`);
}

// ACP / Cursor SDK 是异步协议:在子进程里跑 runners/ 下的脚本,同步等它的 JSON 结果。
// key 走 stdin,不出现在命令行参数里。
const RUNNERS = { acp: "acp.js", "cursor-sdk": "cursor-sdk.mjs" };

function runRunner(name, conn, req, timeoutMs) {
  const script = require("path").join(__dirname, "runners", RUNNERS[conn.api]);
  const input = { ...req, command: conn.command, sdkPath: conn.sdkPath, apiKey: conn.api === "cursor-sdk" ? connectionKey(conn) : undefined };
  const res = spawnSync(process.execPath, [script], {
    input: JSON.stringify(input),
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    env: { ...process.env, EBD_INTERNAL: "1" },
    maxBuffer: 10 * 1024 * 1024
  });
  if (res.error) throw new Error(`provider "${name}": ${res.error.code === "ETIMEDOUT" ? `timed out after ${timeoutMs}ms` : res.error.message}`);
  const line = (res.stdout || "").trim().split("\n").pop();
  let out;
  try {
    out = JSON.parse(line);
  } catch (_) {
    throw new Error(`provider "${name}": runner gave no result${res.stderr ? ": " + res.stderr.slice(0, 300) : ""}`);
  }
  if (!out.ok) throw new Error(out.error);
  return out;
}

// GET /models:chat / responses 走 {baseUrl}/models,messages 走 {root}/v1/models;
// acp 取 session/new 报的可用模型,cursor-sdk 走 Cursor.models.list()
function listModels(name, conn, timeoutMs) {
  if (conn.api === "cli") throw new Error(`provider "${name}" is a local command; it has no model list`);
  if (conn.api === "acp" || conn.api === "cursor-sdk") return runRunner(name, conn, { mode: "models" }, timeoutMs).models;
  const url = conn.api === "messages" ? `${messagesRoot(conn.baseUrl)}/v1/models` : `${trimBase(conn.baseUrl)}/models`;
  const json = curlGetJSON(url, headersFor(conn, connectionKey(conn)), timeoutMs);
  const data = Array.isArray(json && json.data) ? json.data : Array.isArray(json && json.models) ? json.models : [];
  return data.map(d => (typeof d === "string" ? d : d && (d.id || d.name))).filter(Boolean);
}

// 新建连接:preset 打底,显式参数覆盖
function buildConnection(opts) {
  const preset = opts.preset ? PRESETS[opts.preset] : null;
  if (opts.preset && !preset) throw new Error(`unknown preset "${opts.preset}" (one of ${Object.keys(PRESETS).join(", ")})`);
  const { note, ...base } = preset || {};
  const conn = { ...base };
  for (const k of ["api", "baseUrl", "apiKey", "apiKeyEnv", "defaultModel", "modelFlag", "auth", "sdkPath"]) {
    if (opts[k] !== undefined) conn[k] = opts[k];
  }
  if (opts.apiKey !== undefined && opts.apiKeyEnv === undefined) delete conn.apiKeyEnv; // 明文 key 覆盖 preset 的环境变量名
  if (opts.command) conn.command = opts.command;
  if (opts.timeoutMs !== undefined) {
    const n = Number(opts.timeoutMs);
    if (!Number.isInteger(n) || n <= 0) throw new Error("--timeout-ms must be a positive integer");
    conn.timeoutMs = n;
  }
  if (opts.headers) conn.headers = { ...(conn.headers || {}), ...opts.headers };
  if (!conn.api) throw new Error("--api is required (cli | chat | responses | messages) unless --preset is given");
  if (!APIS.includes(conn.api)) throw new Error(`--api must be one of ${APIS.join(", ")}`);
  if ((conn.api === "cli" || conn.api === "acp") && !conn.command) throw new Error(`--command is required for --api ${conn.api}`);
  if (["chat", "responses", "messages"].includes(conn.api) && !conn.baseUrl) throw new Error("--base-url is required");
  return conn;
}

module.exports = {
  APIS, PURPOSES, FOLLOWS, PRESETS,
  legacyConnection, connectionKey, resolveTarget, callConnection, listModels, buildConnection,
  extractChatContent, extractMessagesContent, extractResponsesContent, messagesRoot
};
