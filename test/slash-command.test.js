// /english-by-default 命令的测试:命令文件、模式切换、hook 生效、安装与卸载。
// 每个用例都用自己的临时 HOME,子进程的 HOME / EBD_HOME 都指过去,不碰真实配置。
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const test = require("node:test");
const assert = require("node:assert/strict");

const ROOT = path.join(__dirname, "..");
const EBD = path.join(ROOT, "bin", "ebd.js");
const HOOK = path.join(ROOT, "hooks", "claude-code-hook.js");
const slash = require("../src/slash-command");

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ebd-slash-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, EBD_HOME: path.join(home, "data") };
  delete env.EBD_INTERNAL;
  fs.mkdirSync(env.EBD_HOME);
  const run = (cmd, args, input = "") => {
    const r = spawnSync(cmd, args, { env, input, encoding: "utf8" });
    assert.equal(r.status, 0, `${cmd} ${args.join(" ")}: ${r.stdout}${r.stderr}`);
    return r.stdout;
  };
  const configFile = path.join(env.EBD_HOME, "config.json");
  const box = {
    home, env, configFile,
    settingsFile: path.join(home, ".claude", "settings.json"),
    command: (name) => path.join(home, ".claude", "commands", `${name}.md`),
    ebd: (...args) => run(process.execPath, [EBD, ...args]),
    slash: (args) => run(process.execPath, [EBD, "slash"], args + "\n"),
    bash: (script) => run("bash", ["-c", script]),
    hook: (prompt, session_id = "s") => {
      const out = run(process.execPath, [HOOK], JSON.stringify({ session_id, prompt }));
      return out ? JSON.parse(out) : {};
    },
    config: () => JSON.parse(fs.readFileSync(configFile, "utf8")),
    writeSettings: (s) => {
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), s);
    }
  };
  fs.writeFileSync(configFile, JSON.stringify({
    mode: "block",
    stopwords: ["mine"],
    custom: { keep: true },
    llm: { command: ["node", path.join(ROOT, "test", "fake-llm.js")] }
  }));
  return box;
}

// 按 Claude Code 的方式展开命令正文,取出 ```! 里要执行的脚本
function scriptOf(markdown, args, pluginRoot) {
  const m = /```!\n([\s\S]*?)\n```/.exec(markdown);
  assert.ok(m, "命令文件里应有 ```! 代码块");
  let s = m[1];
  if (pluginRoot) s = s.split("${CLAUDE_PLUGIN_ROOT}").join(pluginRoot);
  return s.split("$ARGUMENTS").join(args);
}

test("命令文件: 两个名字都在,ebd 只是别名,用 CLAUDE_PLUGIN_ROOT 而不是写死路径", () => {
  const read = (n) => fs.readFileSync(path.join(ROOT, "commands", `${n}.md`), "utf8");
  for (const n of slash.NAMES) {
    // 没有 name 字段时,插件命令只能用 /english-by-default:<名字> 调用
    assert.match(read(n), new RegExp(`^name: ${n}$`, "m"));
    assert.match(read(n), /^disable-model-invocation: true$/m);
    assert.match(read(n), /\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/ebd\.js/);
    assert.doesNotMatch(read(n), /plugins\/cache/);
  }
  const body = (n) => read(n).split("---\n").slice(2).join("---\n");
  assert.equal(body("ebd"), body("english-by-default"));
});

test("切换: 每个模式都写进配置,其他设置保留,紧接着的 hook 按新模式执行", (t) => {
  const box = sandbox(t);
  const md = fs.readFileSync(path.join(ROOT, "commands", "english-by-default.md"), "utf8");
  const run = (args) => box.bash(scriptOf(md, args, ROOT));

  assert.match(run("warn"), /当前模式: warn/);
  assert.equal(box.config().mode, "warn");
  assert.match(box.hook("帮我写个爬虫", "w").hookSpecificOutput.additionalContext, /for reference only/);

  assert.match(run("log"), /当前模式: log/);
  assert.equal(box.config().mode, "log");
  assert.deepEqual(box.hook("帮我写个爬虫", "l"), {});

  assert.match(run("block"), /当前模式: block/);
  assert.equal(box.config().mode, "block");
  assert.equal(box.hook("帮我写个爬虫", "b").decision, "block");

  assert.deepEqual(box.config().stopwords, ["mine"]);
  assert.deepEqual(box.config().custom, { keep: true });
});

test("查看: 不带参数显示当前模式和可选项,status 带队列统计,都不改配置", (t) => {
  const box = sandbox(t);
  const before = fs.readFileSync(box.configFile, "utf8");
  const shown = box.slash("");
  assert.match(shown, /当前模式: block/);
  assert.match(shown, /block \| warn \| log/);
  assert.match(box.slash("status"), /模式: block {2}队列: 0\//);
  assert.equal(fs.readFileSync(box.configFile, "utf8"), before);
});

test("无效参数: 说明可用值和当前模式,配置原样不动,特殊字符不会被 shell 执行", (t) => {
  const box = sandbox(t);
  const before = fs.readFileSync(box.configFile, "utf8");
  const md = fs.readFileSync(path.join(ROOT, "commands", "english-by-default.md"), "utf8");
  const pwned = path.join(box.home, "pwned");
  for (const bad of ["loud", "BLOCK", "block now", `x"; touch "${pwned}"; echo "`, `$(touch "${pwned}")`, "it's `id`"]) {
    const out = box.bash(scriptOf(md, bad, ROOT));
    assert.ok(out.includes(`无效参数 "${bad.slice(0, 80)}"`), out);
    assert.match(out, /block \| warn \| log \| status/);
    assert.match(out, /当前模式仍是 block/);
  }
  assert.equal(fs.existsSync(pwned), false);
  assert.equal(fs.readFileSync(box.configFile, "utf8"), before);
});

test("config.json 不是合法 JSON: 拒绝切换,文件原样不动", (t) => {
  const box = sandbox(t);
  const broken = '{ "mode": "block", "providers": { "mine": {} }, }';
  fs.writeFileSync(box.configFile, broken);
  assert.match(box.slash("log"), /切换失败.*不是合法 JSON/);
  const cli = spawnSync(process.execPath, [EBD, "mode", "log"], { env: box.env, encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /不是合法 JSON/);
  assert.equal(fs.readFileSync(box.configFile, "utf8"), broken);
});

test("还没有 config.json 时也能切换", (t) => {
  const box = sandbox(t);
  fs.unlinkSync(box.configFile);
  assert.match(box.slash("log"), /当前模式: log/);
  assert.equal(box.config().mode, "log");
});

test("被拦之后切到 log / warn: 同一会话的下一条就按新模式走,不再要求重写", (t) => {
  const box = sandbox(t);
  for (const mode of ["log", "warn"]) {
    box.slash("block");
    assert.equal(box.hook("帮我重构这个函数", mode).decision, "block");
    assert.deepEqual(box.hook(`/english-by-default ${mode}`, mode), {}); // 命令本身不会被拦
    box.slash(mode);
    assert.equal(box.hook("帮我重构这个函数", mode).decision, undefined);
    box.slash("block");
    // 旧的待重写记录已清掉,切回 block 后英文输入不会再被拿去比对
    assert.deepEqual(box.hook("FAILWORD an unrelated prompt", mode), {});
  }
});

test("被拦之后切到 warn: giveup 仍给出译文", (t) => {
  const box = sandbox(t);
  box.hook("帮我重构这个函数");
  box.slash("warn");
  assert.match(box.hook("giveup").hookSpecificOutput.additionalContext, /English translation/);
});

test("安装: 保留已有设置,写入的命令能直接运行,重复安装不重复写 hook", (t) => {
  const box = sandbox(t);
  const mine = {
    permissions: { allow: ["Bash(ls:*)"] },
    env: { A: "1" },
    hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo mine" }] }] }
  };
  box.writeSettings(JSON.stringify(mine));
  fs.mkdirSync(path.dirname(box.command("other")), { recursive: true });
  fs.writeFileSync(box.command("other"), "other");

  box.ebd("install", "claude-code");
  box.ebd("install", "claude-code");
  const s = JSON.parse(fs.readFileSync(box.settingsFile, "utf8"));
  assert.deepEqual(s.permissions, mine.permissions);
  assert.deepEqual(s.env, mine.env);
  assert.deepEqual(s.hooks.UserPromptSubmit[0], mine.hooks.UserPromptSubmit[0]);
  assert.equal(s.hooks.UserPromptSubmit.length, 2);

  for (const [name, mode] of [["english-by-default", "warn"], ["ebd", "log"]]) {
    const md = fs.readFileSync(box.command(name), "utf8");
    assert.doesNotMatch(md, /CLAUDE_PLUGIN_ROOT/);
    box.bash(scriptOf(md, mode));
    assert.equal(box.config().mode, mode);
  }

  box.ebd("uninstall", "claude-code");
  for (const n of slash.NAMES) assert.equal(fs.existsSync(box.command(n)), false);
  assert.equal(fs.readFileSync(box.command("other"), "utf8"), "other");
  assert.deepEqual(JSON.parse(fs.readFileSync(box.settingsFile, "utf8")), mine);
  assert.equal(box.config().mode, "log"); // 卸载不动 ebd 自己的配置
});

test("安装: 旧版只装过 hook 的,重新安装会补上命令", (t) => {
  const box = sandbox(t);
  box.ebd("install", "claude-code");
  for (const n of slash.NAMES) fs.unlinkSync(box.command(n));
  const before = fs.readFileSync(box.settingsFile, "utf8");
  box.ebd("install", "claude-code");
  for (const n of slash.NAMES) assert.ok(fs.existsSync(box.command(n)));
  assert.equal(fs.readFileSync(box.settingsFile, "utf8"), before);
});

test("安装和卸载: 用户自己的同名命令不覆盖也不删除", (t) => {
  const box = sandbox(t);
  fs.mkdirSync(path.dirname(box.command("ebd")), { recursive: true });
  fs.writeFileSync(box.command("ebd"), "my own command\n");
  assert.match(box.ebd("install", "claude-code"), /没有覆盖/);
  assert.equal(fs.readFileSync(box.command("ebd"), "utf8"), "my own command\n");
  assert.ok(fs.existsSync(box.command("english-by-default")));
  box.ebd("uninstall", "claude-code");
  assert.equal(fs.readFileSync(box.command("ebd"), "utf8"), "my own command\n");
  assert.equal(fs.existsSync(box.command("english-by-default")), false);
});

test("安装: settings.json 不是合法 JSON 时中止,不写命令", (t) => {
  const box = sandbox(t);
  box.writeSettings("{ broken");
  const r = spawnSync(process.execPath, [EBD, "install", "claude-code"], { env: box.env, encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(fs.readFileSync(box.settingsFile, "utf8"), "{ broken");
  assert.equal(fs.existsSync(box.command("ebd")), false);
});

test("卸载: 和本 hook 放在同一组的用户 hook 会保留", (t) => {
  const box = sandbox(t);
  box.ebd("install", "claude-code");
  const s = JSON.parse(fs.readFileSync(box.settingsFile, "utf8"));
  const mine = { type: "command", command: "echo mine" };
  s.hooks.UserPromptSubmit[0].hooks.push(mine);
  box.writeSettings(JSON.stringify(s));
  box.ebd("uninstall", "claude-code");
  assert.deepEqual(JSON.parse(fs.readFileSync(box.settingsFile, "utf8")).hooks.UserPromptSubmit, [{ hooks: [mine] }]);
});

test("卸载: settings.json 已经没了也会清掉命令", (t) => {
  const box = sandbox(t);
  box.ebd("install", "claude-code");
  fs.unlinkSync(box.settingsFile);
  box.ebd("uninstall", "claude-code");
  for (const n of slash.NAMES) assert.equal(fs.existsSync(box.command(n)), false);
});

test("renderCommand: 安装路径里的 $ 和引号会转义,脚本仍指向原路径", (t) => {
  const box = sandbox(t);
  const odd = path.join(box.home, 'a $HOME "b" `c`');
  fs.mkdirSync(path.join(odd, "bin"), { recursive: true });
  fs.writeFileSync(path.join(odd, "bin", "ebd.js"), 'console.log("reached " + process.argv[2])');
  assert.equal(box.bash(scriptOf(slash.renderCommand("ebd", odd), "warn")), "reached slash\n");
});
