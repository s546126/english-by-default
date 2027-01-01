// 把 ebd 当成真正的命令来跑:退出码、stderr 和安装行为
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const EBD = path.join(__dirname, "..", "bin", "ebd.js");
const FAKE_LLM = path.join(__dirname, "fake-llm.js");

function sandbox(t, command = ["node", FAKE_LLM]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ebd-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ebdHome = path.join(home, "data");
  const settings = path.join(home, ".claude", "settings.json");
  fs.mkdirSync(ebdHome);
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(path.join(ebdHome, "config.json"), JSON.stringify({ mode: "block", llm: { command } }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, EBD_HOME: ebdHome };
  return {
    settings,
    run: (...args) => spawnSync(process.execPath, [EBD, ...args], { env, encoding: "utf8", timeout: 20000 })
  };
}

test("未知命令和无效模式以非零退出,不再当成成功", (t) => {
  const { run } = sandbox(t);
  const unknown = run("bogus");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /bogus/);
  assert.equal(run("mode", "bogus").status, 1);
  assert.match(run("mode").stdout, /block/);
});

test("--version 打印 package.json 的版本,--help 正常退出", (t) => {
  const { run } = sandbox(t);
  assert.equal(run("--version").stdout.trim(), require("../package.json").version);
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /ebd install claude-code/);
});

test("web 拒绝无效端口", (t) => {
  const { run } = sandbox(t);
  for (const port of ["99999", "abc", "0"]) {
    const r = run("web", port);
    assert.equal(r.status, 1, port);
    assert.match(r.stderr, /65535/);
  }
});

test("gate 翻译成功时 stderr 为空;失败时原样输出并在 stderr 说明", (t) => {
  const ok = sandbox(t).run("gate", "帮我重构这个函数");
  assert.equal(ok.stdout.trim(), "Please refactor this function to be more readable");
  assert.equal(ok.stderr, "");
  const bad = sandbox(t, ["ebd-no-such-command"]).run("gate", "帮我重构这个函数");
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout.trim(), "帮我重构这个函数");
  assert.match(bad.stderr, /翻译失败/);
});

test("没装插件时 install 写入一次 hook,uninstall 还原", (t) => {
  const { run, settings } = sandbox(t);
  run("install", "claude-code");
  run("install", "claude-code");
  const list = JSON.parse(fs.readFileSync(settings, "utf8")).hooks.UserPromptSubmit;
  assert.equal(list.length, 1);
  run("uninstall", "claude-code");
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), {});
});

test("插件已启用时 install 不再装第二份 hook;停用的插件不算", (t) => {
  const { run, settings } = sandbox(t);
  const on = { enabledPlugins: { "english-by-default@english-by-default": true } };
  fs.writeFileSync(settings, JSON.stringify(on));
  assert.match(run("install", "claude-code").stdout, /插件/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), on);
  assert.equal(fs.existsSync(path.join(path.dirname(settings), "commands")), false);

  fs.writeFileSync(settings, JSON.stringify({ enabledPlugins: { "english-by-default@english-by-default": false } }));
  run("install", "claude-code");
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).hooks.UserPromptSubmit.length, 1);
});
