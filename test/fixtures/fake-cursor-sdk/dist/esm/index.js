// 测试桩:@cursor/sdk 的最小替身(Agent.prompt / Cursor.models.list / emptyFs)。
// 检查 ebd 只给文字、不给工具、不让碰本机文件;调用参数写进 FAKE_CURSOR_LOG。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const EMPTY = { kind: "empty-fs" };
export function emptyFs() { return EMPTY; }

export const Cursor = {
  models: {
    async list({ apiKey } = {}) {
      if (apiKey !== "ck-test") throw new Error("401 unauthorized");
      return [{ id: "composer-2", displayName: "Composer 2" }, { id: "gpt-5", displayName: "GPT-5" }];
    }
  }
};

export const Agent = {
  async prompt(message, opts = {}) {
    if (opts.apiKey !== "ck-test") throw new Error("401 unauthorized");
    if (process.env.FAKE_CURSOR_LOG) {
      fs.writeFileSync(process.env.FAKE_CURSOR_LOG, JSON.stringify({
        model: opts.model, tools: opts.tools, emptyFs: opts.local && opts.local.fs === EMPTY,
        settingSources: opts.local && opts.local.settingSources, stateDir: opts.local && opts.local.cwd,
        stateDirExisted: !!(opts.local && fs.existsSync(opts.local.cwd))
      }));
    }
    if (opts.model.id === "broken") return { id: "r1", status: "error", error: { message: "model failed" } };
    const fakeLlm = path.join(here, "../../../../fake-llm.js");
    const text = spawnSync(process.execPath, [fakeLlm, message], { encoding: "utf8" }).stdout.trim();
    return { id: "r1", status: "finished", result: text };
  }
};
