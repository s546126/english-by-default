// 每一轮判定的流水(turns.jsonl):给侧边栏(plugins/ebd-sidebar)读,
// 一行一轮,只追加;超过上限时裁到最近 KEEP 行。写失败不影响关卡本身。
const fs = require("fs");
const path = require("path");
const { HOME, ensureHome, withLock } = require("./config");

const KEEP = 200;
const MAX_BYTES = 256 * 1024;

function turnsPath() {
  return path.join(HOME, "turns.jsonl");
}

// 调用方已持有锁
function trim(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  if (lines.length <= KEEP) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, lines.slice(-KEEP).join("\n") + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function num(x) {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

// turn: { sessionId, original, text, passed, accuracy, naturalScore, hint, naturalHint, via, stage2, source }
function appendTurn(turn) {
  try {
    ensureHome();
    const file = turnsPath();
    const row = {
      ts: Date.now(),
      source: turn.source || null,
      sessionId: turn.sessionId || null,
      original: String(turn.original || "").slice(0, 500),
      text: String(turn.text || "").slice(0, 500),
      passed: !!turn.passed,
      accuracy: num(turn.accuracy),
      naturalScore: num(turn.naturalScore),
      hint: turn.hint || null,
      naturalHint: turn.naturalHint || null,
      via: turn.via || null,
      fallback: turn.fallback || null,
      stage2: !!turn.stage2
    };
    // 追加和裁剪在同一把锁里:不然别的会话正在裁剪(读→写临时文件→改名)时追加的这一行会丢
    withLock(file + ".lock", () => {
      fs.appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
      if (fs.statSync(file).size > MAX_BYTES) trim(file);
    });
  } catch (_) { /* 侧边栏数据是锦上添花,写不进去也不挡路 */ }
}

function loadTurns(limit = KEEP) {
  try {
    return fs.readFileSync(turnsPath(), "utf8").split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch (_) { return null; } })
      .filter(Boolean).slice(-limit);
  } catch (_) {
    return [];
  }
}

module.exports = { appendTurn, loadTurns, turnsPath, KEEP };
