#!/usr/bin/env node
// 测试桩:按 ACP v1 说话的 agent(stdio 上按行的 JSON-RPC)。回答复用 fake-llm.js。
// 每轮 prompt 先向客户端要一次工具权限,把客户端的答复、所用模型和 cwd 写进
// FAKE_ACP_LOG;stdout 里夹一行非 JSON 日志,回复分两段 agent_message_chunk 发。
// FAKE_ACP_NEEDS_AUTH=1 时 session/new 报未登录。
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { spawnSync } = require("child_process");

const MODELS = ["gemini-3-flash", "gemini-3-pro"];
let current = MODELS[0];
let cwd = null;
const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
process.stdout.write("antigravity acp server starting (not json)\n");

function ask(id, method, params) {
  return new Promise((resolve) => { waiting.set(id, resolve); send({ id, method, params }); });
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); return; }
  const { id, method, params } = msg;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "google", name: "Google sign-in" }] } });
  if (method === "session/new") {
    if (process.env.FAKE_ACP_NEEDS_AUTH) return send({ id, error: { code: -32000, message: "Authentication required" } });
    cwd = params.cwd;
    return send({ id, result: { sessionId: "sess-1", models: { availableModels: MODELS.map((m) => ({ modelId: m, name: m })), currentModelId: current } } });
  }
  if (method === "session/set_model") {
    if (!MODELS.includes(params.modelId)) return send({ id, error: { code: -32602, message: `unknown model ${params.modelId}` } });
    current = params.modelId;
    return send({ id, result: {} });
  }
  if (method === "session/prompt") {
    const answer = await ask(900, "session/request_permission", { sessionId: params.sessionId, toolCall: { toolCallId: "t1", title: "Read file" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] });
    const prompt = params.prompt.map((b) => b.text).join("");
    const reply = spawnSync(process.execPath, [path.join(__dirname, "fake-llm.js"), prompt], { encoding: "utf8" }).stdout.trim();
    if (process.env.FAKE_ACP_LOG) {
      fs.writeFileSync(process.env.FAKE_ACP_LOG, JSON.stringify({ model: current, permission: answer.result && answer.result.outcome, cwdExisted: fs.existsSync(cwd), cwd }));
    }
    const half = Math.ceil(reply.length / 2);
    for (const part of [reply.slice(0, half), reply.slice(half)]) {
      send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } } } });
    }
    return send({ id, result: { stopReason: "end_turn" } });
  }
  send({ id, error: { code: -32601, message: `no ${method}` } });
});
