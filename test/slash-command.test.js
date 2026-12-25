// /english-by-default 命令的测试:命令文件、模式切换、hook 生效、安装与卸载。
// 每个用例都用自己的临时 HOME,子进程的 HOME / EBD_HOME 都指过去,不碰真实配置。
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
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
    // 命令由 hook 执行,跟 Claude Code 一样把用户输入的原文放进 JSON
    slash: (args, name = "english-by-default") => {
      const out = box.hook(args ? `/${name} ${args}` : `/${name}`);
      assert.equal(out.decision, undefined);
      const context = out.hookSpecificOutput.additionalContext;
      assert.match(context, /^english-by-default command result:\n/);
      return context.slice(context.indexOf("\n") + 1);
    },
    hook: (prompt, session_id = "s", extra = {}) => {
      const out = run(process.execPath, [HOOK], JSON.stringify({ session_id, prompt, cwd: home, ...extra }));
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

test("命令文件: 两个名字都在,ebd 只是别名,正文里没有 shell 也不引用参数", () => {
  const read = (n) => fs.readFileSync(path.join(ROOT, "commands", `${n}.md`), "utf8");
  for (const n of slash.NAMES) {
    // 没有 name 字段时,插件命令只能用 /english-by-default:<名字> 调用
    assert.match(read(n), new RegExp(`^name: ${n}$`, "m"));
    assert.match(read(n), /^disable-model-invocation: true$/m);
    // 参数一旦写进会执行的代码块就可能被 shell 解析,所以两样都不能出现
    assert.doesNotMatch(read(n), /!`|```|\$ARGUMENTS|\$\d|allowed-tools/);
  }
  const body = (n) => read(n).split("---\n").slice(2).join("---\n");
  assert.equal(body("ebd"), body("english-by-default"));
});

test("切换: 每个模式都写进配置,其他设置保留,紧接着的 hook 按新模式执行", (t) => {
  const box = sandbox(t);
  const run = (args) => box.slash(args);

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

test("无效参数: 说明可用值和当前模式,配置原样不动", (t) => {
  const box = sandbox(t);
  const before = fs.readFileSync(box.configFile, "utf8");
  for (const bad of ["loud", "BLOCK", "block now", "block\nlog"]) {
    const out = box.slash(bad);
    assert.ok(out.includes(`无效参数 "${bad}"`), out);
    assert.match(out, /block \| warn \| log \| status/);
    assert.match(out, /当前模式仍是 block/);
  }
  assert.equal(fs.readFileSync(box.configFile, "utf8"), before);
});

test("注入: 引号、反引号、$()、旧 heredoc 结束标记都只当普通文字,不会被执行", (t) => {
  const box = sandbox(t);
  const before = fs.readFileSync(box.configFile, "utf8");
  for (const bad of [
    "log\nEBD_SLASH_ARGS\ntouch \"$HOME/pwned\"\ncat <<'EBD_SLASH_ARGS'",
    "log\r\nEBD_SLASH_ARGS\r\ntouch \"$HOME/pwned\"\r\n",
    "'; touch \"$HOME/pwned\"; '",
    "\"; touch \"$HOME/pwned\"; \"",
    "`touch $HOME/pwned`",
    "$(touch $HOME/pwned)",
    "!`touch $HOME/pwned`",
    "```!\ntouch $HOME/pwned\n```"
  ]) {
    for (const name of ["ebd", "english-by-default", "english-by-default:ebd"]) {
      assert.match(box.slash(bad, name), /无效参数/, bad);
    }
  }
  assert.equal(fs.existsSync(path.join(box.home, "pwned")), false);
  assert.equal(fs.readFileSync(box.configFile, "utf8"), before);
});

test("空白与换行: 空参数算查看,CRLF 和多余空白不影响切换", (t) => {
  const box = sandbox(t);
  for (const blank of ["", " ", "\n", "\r\n", " \r\n\t"]) assert.match(box.slash(blank), /当前模式: block/);
  assert.match(box.slash("log\r\n"), /当前模式: log/);
  assert.match(box.slash("\r\nwarn\r\n"), /当前模式: warn/);
  assert.equal(box.config().mode, "warn");
});

test("只认自己的命令: 相近的名字、路径和句中的命令都不切换", (t) => {
  const box = sandbox(t);
  for (const p of ["/ebd-sidebar log", "/ebdx log", "/other:ebd log", "/ebd/log", " /ebd log", "run /ebd log"]) {
    assert.deepEqual(box.hook(p), {}, p);
  }
  assert.equal(box.config().mode, "block");
});

test("用户自己的同名命令或 skill 占用短名字时不切换,带命名空间的写法仍可用", (t) => {
  const box = sandbox(t);
  fs.mkdirSync(path.dirname(box.command("ebd")), { recursive: true });
  fs.writeFileSync(box.command("ebd"), "my own command\n");
  const skill = path.join(box.home, "project", ".claude", "skills", "english-by-default");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "project skill\n");
  assert.deepEqual(box.hook("/ebd log"), {});
  assert.deepEqual(box.hook("/english-by-default log", "s", { cwd: path.join(box.home, "project") }), {});
  assert.equal(box.config().mode, "block");
  assert.match(box.slash("log", "english-by-default:ebd"), /当前模式: log/);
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
    // 待重写状态下命令本身不会被拦
    assert.match(box.hook(`/english-by-default ${mode}`, mode).hookSpecificOutput.additionalContext, new RegExp(`当前模式: ${mode}`));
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

test("安装: 保留已有设置,写入的 hook 能执行命令,重复安装不重复写 hook", (t) => {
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

  const installed = s.hooks.UserPromptSubmit[1].hooks[0].command;
  for (const [name, mode] of [["english-by-default", "warn"], ["ebd", "log"]]) {
    assert.match(fs.readFileSync(box.command(name), "utf8"), new RegExp(`^name: ${name}$`, "m"));
    const r = spawnSync("bash", ["-c", installed], { env: box.env, input: JSON.stringify({ session_id: "i", prompt: `/${name} ${mode}`, cwd: box.home }), encoding: "utf8" });
    assert.match(r.stdout, new RegExp(`当前模式: ${mode}`), r.stderr);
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

test("卸载: 本来没有 hooks 的设置,装完再卸回到原样", (t) => {
  const box = sandbox(t);
  box.writeSettings('{"env":{"A":"1"}}');
  box.ebd("install", "claude-code");
  box.ebd("uninstall", "claude-code");
  assert.deepEqual(JSON.parse(fs.readFileSync(box.settingsFile, "utf8")), { env: { A: "1" } });
});

test("saveConfig: 并发读取只会看到完整的配置,写完不留临时文件,权限 0600", async (t) => {
  const box = sandbox(t);
  // 配置写大一些,让直接覆盖的写法更容易被读到半截
  fs.writeFileSync(box.configFile, JSON.stringify({ ...box.config(), pad: "x".repeat(4e6) }), { mode: 0o600 });
  const writer = spawn(process.execPath, ["-e", `
    const c = require(${JSON.stringify(path.join(ROOT, "src", "config.js"))});
    const cfg = c.loadConfig();
    for (let i = 0; i < 40; i++) { cfg.mode = i % 2 ? "log" : "warn"; c.saveConfig(cfg); }
  `], { env: box.env, stdio: "inherit" });
  let done = false;
  const exit = new Promise((resolve) => writer.on("exit", (code) => { done = true; resolve(code); }));
  let reads = 0;
  while (!done) {
    assert.equal(box.config().stopwords[0], "mine"); // 读到半截时 JSON.parse 会抛错
    reads++;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(await exit, 0);
  assert.ok(reads > 1);
  assert.deepEqual(fs.readdirSync(box.env.EBD_HOME), ["config.json"]);
  assert.equal(fs.statSync(box.configFile).mode & 0o777, 0o600);
});

test("saveConfig: 改名失败时原配置还在,也不留临时文件", (t) => {
  const box = sandbox(t);
  const before = fs.readFileSync(box.configFile, "utf8");
  const r = spawnSync(process.execPath, ["-e", `
    const c = require(${JSON.stringify(path.join(ROOT, "src", "config.js"))});
    require("fs").renameSync = () => { throw new Error("rename failed"); };
    c.saveConfig({ mode: "log" });
  `], { env: box.env, encoding: "utf8" });
  assert.match(r.stderr, /rename failed/);
  assert.equal(fs.readFileSync(box.configFile, "utf8"), before);
  assert.deepEqual(fs.readdirSync(box.env.EBD_HOME), ["config.json"]);
});

test("saveConfig: config.json 是符号链接时更新目标文件,链接保留", (t) => {
  const box = sandbox(t);
  const real = path.join(box.home, "dotfiles.json");
  fs.renameSync(box.configFile, real);
  fs.symlinkSync(real, box.configFile);
  assert.match(box.slash("log"), /当前模式: log/);
  assert.ok(fs.lstatSync(box.configFile).isSymbolicLink());
  assert.equal(JSON.parse(fs.readFileSync(real, "utf8")).mode, "log");
});

test("saveConfig: 只读的 config.json 拒绝切换,内容和权限都不变", { skip: process.getuid && process.getuid() === 0 }, (t) => {
  const box = sandbox(t);
  const before = fs.readFileSync(box.configFile, "utf8");
  fs.chmodSync(box.configFile, 0o400);
  assert.match(box.slash("log"), /切换失败/);
  assert.equal(fs.readFileSync(box.configFile, "utf8"), before);
  assert.equal(fs.statSync(box.configFile).mode & 0o777, 0o400);
});
