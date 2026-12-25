// 模式的查看与切换:`ebd mode`、`ebd stats` 和 /english-by-default 命令共用
const fs = require("fs");
const os = require("os");
const path = require("path");
const { HOME, saveConfig } = require("./config");
const { loadQueue, dueEntries, averageOf } = require("./queue");
const { ownerOf } = require("./slash-command");

const MODES = ["block", "warn", "log"];

function setMode(cfg, mode) {
  cfg.mode = mode;
  saveConfig(cfg);
}

function modeLine(cfg) {
  return `当前模式: ${cfg.mode} (block=阻断 warn=提示 log=放过并记录)`;
}

function fmtDate(ts) {
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
}

function statsText(cfg) {
  const entries = loadQueue();
  const due = dueEntries(entries);
  const scored = entries.filter((e) => e.lastScore !== null);
  const avg = scored.length ? Math.round(scored.reduce((s, e) => s + e.lastScore, 0) / scored.length) : "-";
  const nextTs = entries.length ? Math.min(...entries.map((e) => e.nextReview)) : null;
  const acc = averageOf(entries, "accuracy");
  const nat = averageOf(entries, "naturalScore");
  const lines = [
    `模式: ${cfg.mode}  队列: ${entries.length}/${cfg.queueSize}  数据目录: ${HOME}`,
    `到期待复习: ${due.length}  复习平均分: ${avg}  紧急放行未翻译: ${entries.filter((e) => e.skipped && !e.english).length}`,
    `英文重写均分: 准确性 ${acc === null ? "-" : acc}  地道性 ${nat === null ? "-" : nat}`
  ];
  if (nextTs) lines.push(`最近一次复习到期: ${fmtDate(nextTs)}`);
  return lines.join("\n");
}

// 插件命令也可以写成 /english-by-default:ebd。命令必须顶格写,前面有空格时
// Claude Code 不当命令处理,这里也不当。
const COMMAND_RE = /^\/(english-by-default:)?(english-by-default|ebd)(?:\s+([\s\S]*))?$/;

// 用户或项目自己有同名命令/skill 时,短名字运行的是他们的,不能跟着切模式
function takenByUser(name, cwd) {
  const roots = new Set([os.homedir(), cwd, process.env.CLAUDE_PROJECT_DIR].filter(Boolean));
  return [...roots].some((root) =>
    ownerOf(path.join(root, ".claude", "commands", `${name}.md`)) === "foreign" ||
    fs.existsSync(path.join(root, ".claude", "skills", name, "SKILL.md")));
}

// prompt 是本插件的命令时返回去掉首尾空白(含 CRLF)的参数,否则返回 null
function parseCommand(prompt, cwd) {
  const m = COMMAND_RE.exec(prompt);
  if (!m || (!m[1] && takenByUser(m[2], cwd))) return null;
  return (m[3] || "").trim();
}

function runCommand(cfg, arg) {
  if (!arg) return `${modeLine(cfg)}\n切换: /english-by-default block | warn | log    查看统计: /english-by-default status`;
  if (arg === "status") return statsText(cfg);
  if (!MODES.includes(arg)) {
    return `❌ 无效参数 "${arg.slice(0, 80)}"。可用: block | warn | log | status。配置没有改动,当前模式仍是 ${cfg.mode}。`;
  }
  try {
    setMode(cfg, arg);
  } catch (e) {
    return `❌ 切换失败: ${e.message}`;
  }
  return `${modeLine(cfg)}\n已保存,下一条输入起生效。`;
}

module.exports = { MODES, setMode, modeLine, fmtDate, statsText, parseCommand, runCommand };
