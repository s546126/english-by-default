#!/usr/bin/env node
// ACP(Agent Client Protocol,JSON-RPC 2.0,按行分隔,走 stdio)的一次性客户端:
// 拉起 agent(比如 Antigravity 的 `agy acp`),新建会话,发一条 prompt,把
// agent_message_chunk 拼成回复。ebd 只要文字:agent 要用工具时一律拒绝权限,
// 文件 / 终端能力都不声明。
//
// 输入(stdin JSON):{ mode: "prompt" | "models", command: [...], model?, prompt?, cwd? }
// 输出(stdout JSON):{ ok: true, text } | { ok: true, models: [...] } | { ok: false, error }
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");

function readStdin() {
  return new Promise((resolve) => {
    let s = "";
    process.stdin.on("data", (c) => (s += c));
    process.stdin.on("end", () => resolve(s));
  });
}

let madeCwd = null;

function done(obj, code = 0) {
  if (madeCwd) { try { fs.rmSync(madeCwd, { recursive: true, force: true }); } catch (_) {} madeCwd = null; }
  process.stdout.write(JSON.stringify(obj) + "\n");
  process.exit(code);
}

async function main() {
  const req = JSON.parse(await readStdin());
  const cmd = req.command;
  if (!Array.isArray(cmd) || cmd.length === 0) return done({ ok: false, error: "acp: command is empty" });

  // 会话放在空的临时目录里,agent 看不到用户的项目
  const cwd = req.cwd || (madeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ebd-acp-")));
  const child = spawn(cmd[0], cmd.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, EBD_INTERNAL: "1" } });
  let stderr = "";
  child.stderr.on("data", (c) => { if (stderr.length < 4000) stderr += c; });
  child.on("error", (e) => done({ ok: false, error: `acp: cannot start ${cmd[0]}: ${e.message}` }));
  child.on("exit", (code) => done({ ok: false, error: `acp: ${cmd[0]} exited ${code} before replying${stderr ? ": " + stderr.trim().slice(0, 300) : ""}` }));

  let nextId = 1;
  const pending = new Map();
  let text = "";
  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, method });
    send({ id, method, params });
  });

  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return; } // agent 的日志行
    if (msg.id !== undefined && pending.has(msg.id) && (msg.result !== undefined || msg.error)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        const e = new Error(`${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`);
        e.code = msg.error.code;
        p.reject(e);
      } else p.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") {
      const u = msg.params && msg.params.update;
      if (u && u.sessionUpdate === "agent_message_chunk" && u.content && u.content.type === "text") text += u.content.text;
      return;
    }
    if (msg.method && msg.id !== undefined) {
      // agent 向客户端发的请求:权限一律取消,其余能力没声明过
      if (msg.method === "session/request_permission") send({ id: msg.id, result: { outcome: { outcome: "cancelled" } } });
      else send({ id: msg.id, error: { code: -32601, message: `english-by-default does not support ${msg.method}` } });
    }
  });

  try {
    const init = await call("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "english-by-default", version: "0.2.0" }
    });
    let session;
    try {
      session = await call("session/new", { cwd, mcpServers: [] });
    } catch (e) {
      const methods = (init && init.authMethods || []).map((m) => m.name || m.id).join(", ");
      if (e.code === -32000 || /auth/i.test(e.message)) {
        throw new Error(`${e.message}; sign in first${methods ? ` (${methods})` : ""}, e.g. \`agy acp --login\``);
      }
      throw e;
    }
    const available = (session.models && session.models.availableModels) || [];
    if (req.mode === "models") {
      return done({ ok: true, models: available.map((m) => m.modelId || m.id).filter(Boolean), current: session.models && session.models.currentModelId });
    }
    if (req.model && !(session.models && session.models.currentModelId === req.model)) {
      // 显式选的模型设不上就报错,不悄悄用 agent 的默认模型
      await call("session/set_model", { sessionId: session.sessionId, modelId: req.model });
    }
    const result = await call("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: req.prompt }] });
    if (result && result.stopReason && result.stopReason !== "end_turn" && !text) {
      throw new Error(`agent stopped (${result.stopReason}) without a reply`);
    }
    child.removeAllListeners("exit");
    child.kill();
    done({ ok: true, text: text.trim(), stopReason: result && result.stopReason });
  } catch (e) {
    child.removeAllListeners("exit");
    child.kill();
    done({ ok: false, error: `acp: ${e.message}` });
  }
}

main().catch((e) => done({ ok: false, error: `acp: ${e.message}` }));
