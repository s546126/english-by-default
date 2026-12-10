#!/usr/bin/env node
// Cursor Agent SDK(@cursor/sdk)的一次性调用:Agent.prompt 跑一条 prompt。
// ebd 只要文字:tools: [] 不给任何内置工具,local.fs 用空树,agent 碰不到本机
// 文件、shell 和 git;项目规则也不加载(settingSources: [])。
//
// 输入(stdin JSON):{ mode: "prompt" | "models", apiKey, model?, prompt?, sdkPath? }
// 输出(stdout JSON):{ ok: true, text } | { ok: true, models } | { ok: false, error }
// @cursor/sdk 不是 ebd 的依赖:按 sdkPath → 正常解析 → 全局 npm 目录 的顺序找。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function done(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
  process.exit(0);
}

async function loadSdk(sdkPath) {
  const tries = [];
  if (sdkPath) tries.push(pathToFileURL(fs.statSync(sdkPath).isDirectory() ? path.join(sdkPath, "dist/esm/index.js") : sdkPath).href);
  tries.push("@cursor/sdk");
  const root = spawnSync("npm", ["root", "-g"], { encoding: "utf8" });
  if (root.status === 0 && root.stdout.trim()) tries.push(pathToFileURL(path.join(root.stdout.trim(), "@cursor/sdk/dist/esm/index.js")).href);
  const errors = [];
  for (const spec of tries) {
    try {
      return await import(spec);
    } catch (e) {
      errors.push(`${spec}: ${e.code || e.message}`);
    }
  }
  throw new Error(`@cursor/sdk not found (npm install -g @cursor/sdk, Node >= 22.13, or set sdkPath). Tried ${errors.join("; ")}`);
}

let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", async () => {
  let stateDir;
  let out;
  try {
    out = await run(JSON.parse(input), (dir) => (stateDir = dir));
  } catch (e) {
    out = { ok: false, error: `cursor-sdk: ${e.message}` };
  } finally {
    if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
  }
  done(out);
});

async function run(req, keepStateDir) {
  const sdk = await loadSdk(req.sdkPath);
  if (!req.apiKey) throw new Error("no Cursor API key (set CURSOR_API_KEY, or --key-env / --key)");
  if (req.mode === "models") {
    const list = await sdk.Cursor.models.list({ apiKey: req.apiKey });
    return { ok: true, models: list.map((m) => m.id) };
  }
  if (!req.model) throw new Error("a model is required for local Cursor agents (ebd provider models <name> lists them)");
  // SDK 把 agent 状态和记录写在 local.cwd 下:用临时目录,跑完删掉
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ebd-cursor-"));
  keepStateDir(stateDir);
  const result = await sdk.Agent.prompt(req.prompt, {
    apiKey: req.apiKey,
    model: { id: req.model },
    tools: [],
    local: { cwd: stateDir, fs: sdk.emptyFs(), settingSources: [] }
  });
  if (result.status !== "finished") {
    const why = result.error ? (result.error.message || JSON.stringify(result.error)) : result.status;
    throw new Error(`cursor run ${result.status}: ${String(why).slice(0, 300)}`);
  }
  return { ok: true, text: String(result.result || "").trim() };
}
