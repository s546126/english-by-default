#!/usr/bin/env node
// 测试桩:模拟 CLIProxyAPI 这类本机网关,同时提供 OpenAI Chat Completions /
// Responses / Anthropic Messages / 模型列表。回答内容复用 fake-llm.js 的规则。
// 要求 key 为 "sk-test"(Bearer 或 x-api-key);GET /_last 返回上一次调用的摘要。
const http = require("http");
const path = require("path");
const { spawnSync } = require("child_process");

const KEY = "sk-test";
let last = null;

function reply(prompt) {
  const r = spawnSync(process.execPath, [path.join(__dirname, "fake-llm.js"), prompt], { encoding: "utf8" });
  return r.stdout.trim();
}

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", c => (body += c));
  req.on("end", () => {
    if (req.url === "/_last") return send(res, 200, last);
    const auth = req.headers.authorization === `Bearer ${KEY}` ? "bearer" : req.headers["x-api-key"] === KEY ? "x-api-key" : null;
    if (!auth) return send(res, 401, { error: { message: "invalid api key" } });
    if (req.method === "GET" && (req.url === "/v1/models")) {
      return send(res, 200, { object: "list", data: [{ id: "gemini-2.5-flash" }, { id: "gpt-5-codex" }, { id: "claude-sonnet-4-5" }] });
    }
    let json = {};
    try { json = JSON.parse(body || "{}"); } catch (_) { return send(res, 400, { error: { message: "bad json" } }); }
    const extra = req.headers["x-ebd-extra"] || null;
    if (req.url === "/v1/chat/completions") {
      const prompt = json.messages[json.messages.length - 1].content;
      last = { api: "chat", auth, model: json.model, extra };
      return send(res, 200, { choices: [{ message: { role: "assistant", content: reply(prompt) } }] });
    }
    if (req.url === "/v1/responses") {
      last = { api: "responses", auth, model: json.model, extra };
      return send(res, 200, { output: [{ type: "message", content: [{ type: "output_text", text: reply(json.input) }] }] });
    }
    if (req.url === "/v1/messages") {
      const prompt = json.messages[json.messages.length - 1].content;
      last = { api: "messages", auth, model: json.model, extra, version: req.headers["anthropic-version"] || null };
      return send(res, 200, { content: [{ type: "thinking", thinking: "…" }, { type: "text", text: reply(prompt) }] });
    }
    send(res, 404, { error: { message: "not found " + req.url } });
  });
});

server.listen(0, "127.0.0.1", () => console.log(`READY ${server.address().port}`));
