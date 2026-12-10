// `ebd provider ...` 和 `ebd model ...`:提供方增删查测、拉模型列表、用途绑定。
// 函数只拼输出行、改 cfg,落盘由调用方传进来的 save 完成,方便单测。
const P = require("./providers");

const LEGACY = ["cli", "openai", "anthropic"];

function maskKey(k) {
  if (!k) return null;
  if (k.length <= 8) return "*".repeat(k.length);
  return k.slice(0, 4) + "…" + k.slice(-4);
}

// 解析 --flag value;--header 可重复,形如 "Name: value" 或 Name=value
function parseFlags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const k = a.slice(2);
    if (k === "force" || k === "save" || k === "follow") { out[k] = true; continue; }
    const v = args[i + 1];
    if (v === undefined) throw new Error(`${a} needs a value`);
    i++;
    if (k === "header") {
      const m = v.match(/^([^:=]+)[:=]\s*(.*)$/);
      if (!m) throw new Error(`--header must look like "Name: value": ${v}`);
      out.headers = { ...(out.headers || {}), [m[1].trim()]: m[2] };
    } else {
      out[k] = v;
    }
  }
  return out;
}

function keyText(conn) {
  if (conn.api === "cli" || conn.api === "acp") return null;
  if (conn.apiKeyEnv) return `环境变量 ${conn.apiKeyEnv}${process.env[conn.apiKeyEnv] ? "" : "(当前未设置)"}`;
  if (conn.apiKey) return `明文 ${maskKey(conn.apiKey)}`;
  return "无";
}

function describeConn(name, conn) {
  const lines = [`  ${name}  [${conn.api}]`];
  if (conn.api === "cli" || conn.api === "acp") lines.push(`      command: ${(conn.command || []).join(" ")}${conn.modelFlag ? `  (模型参数 ${conn.modelFlag})` : ""}`);
  else if (conn.api === "cursor-sdk") lines.push(`      key: ${keyText(conn)}`, ...(conn.sdkPath ? [`      sdkPath: ${conn.sdkPath}`] : []));
  else lines.push(`      baseUrl: ${conn.baseUrl}`, `      key: ${keyText(conn)}`);
  if (conn.headers && Object.keys(conn.headers).length) lines.push(`      headers: ${Object.keys(conn.headers).join(", ")}(值已隐藏)`);
  if (conn.defaultModel) lines.push(`      默认模型: ${conn.defaultModel}`);
  if (conn.timeoutMs) lines.push(`      超时: ${conn.timeoutMs}ms(上限 ${require("./config").MAX_LLM_TIMEOUT_MS}ms)`);
  if (Array.isArray(conn.models) && conn.models.length) lines.push(`      已知模型: ${conn.models.slice(0, 8).join(", ")}${conn.models.length > 8 ? ` … 共 ${conn.models.length} 个` : ""}`);
  return lines;
}

function bindingLines(cfg) {
  const lines = [];
  for (const purpose of ["default", ...P.PURPOSES]) {
    const own = (cfg.models || {})[purpose];
    let text;
    try {
      const t = P.resolveTarget(cfg, purpose === "default" ? undefined : purpose);
      const target = `${t.name}${t.model ? " / " + t.model : ""}`;
      text = own && own.provider ? target : `跟随 ${t.via === "llm" ? "旧版 llm 配置" : t.via} → ${target}`;
    } catch (e) {
      text = `⚠️ ${e.message}`;
    }
    lines.push(`  ${purpose.padEnd(10)} ${text}`);
  }
  return lines;
}

const PURPOSE_HELP = "用途: default(其余用途跟随它) · translate 翻译 · judge 语义判定和两个分数 · refine 第二阶段提示和更地道的说法(默认跟随 judge) · review 复习打分";

function boundTo(cfg, name) {
  return Object.entries(cfg.models || {}).filter(([, b]) => b && b.provider === name).map(([k]) => k);
}

// 返回 { lines, changed }
function timeoutFor(cfg, conn) {
  const own = Number(conn && conn.timeoutMs);
  return Number.isFinite(own) && own > 0 ? Math.min(own, require("./config").MAX_LLM_TIMEOUT_MS) : cfg.llm.timeoutMs;
}

function cmdProvider(cfg, args, opts = {}) {
  const [sub, ...rest] = args;
  cfg.providers = cfg.providers || {};
  cfg.models = cfg.models || {};

  if (!sub || sub === "list") {
    const names = Object.keys(cfg.providers);
    const lines = ["模型提供方:"];
    if (names.length === 0) lines.push("  (还没有;下面的用途都用旧版 llm 配置)");
    for (const n of names) lines.push(...describeConn(n, cfg.providers[n]));
    lines.push("", "用途绑定:", ...bindingLines(cfg), "",
      "添加: ebd provider add <名字> --preset <预设> [--model M]   预设: " + Object.keys(P.PRESETS).join(", "));
    return { lines };
  }

  if (sub === "presets") {
    const lines = ["预设(ebd provider add <名字> --preset <预设>):"];
    for (const [k, v] of Object.entries(P.PRESETS)) {
      lines.push(`  ${k.padEnd(12)} [${v.api}] ${v.baseUrl || (v.command || []).join(" ")}${v.apiKeyEnv ? "  key: $" + v.apiKeyEnv : ""}${v.defaultModel ? "  默认模型: " + v.defaultModel : ""}`);
      if (v.note) lines.push(`               ${v.note}`);
    }
    return { lines };
  }

  if (sub === "add") {
    const f = parseFlags(rest);
    const name = f._[0];
    if (LEGACY.includes(name)) throw new Error(`${name} 是旧版 llm 配置的保留名(ebd provider ${name} 仍按旧写法改 llm),新提供方请换个名字,比如 ${name}-api`);
    if (!name || !/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new Error("用法: ebd provider add <名字> [--preset P] [--api cli|chat|responses|messages|acp|cursor-sdk] [--sdk-path DIR] [--base-url URL] [--key-env NAME | --key K] [--header 'Name: value'] [--model M] [--command 'claude -p'] [--model-flag --model]");
    const preset = f.preset || (P.PRESETS[name] && !f.api ? name : undefined); // 名字就是预设名时直接套用
    const conn = P.buildConnection({
      preset,
      api: f.api,
      baseUrl: f["base-url"],
      apiKey: f.key,
      apiKeyEnv: f["key-env"],
      defaultModel: f.model,
      modelFlag: f["model-flag"],
      auth: f.auth,
      sdkPath: f["sdk-path"],
      timeoutMs: f["timeout-ms"],
      command: f.command ? f.command.split(/\s+/).filter(Boolean) : undefined,
      headers: f.headers
    });
    const existed = !!cfg.providers[name];
    cfg.providers[name] = conn;
    const lines = [`${existed ? "已更新" : "已添加"}提供方 ${name}${preset ? `(预设 ${preset})` : ""}:`, ...describeConn(name, conn)];
    if (f.key) lines.push("⚠️ --key 会把明文 key 写进 config.json(仅本人可读 0600)。更推荐 --key-env <环境变量名>。");
    if (preset && P.PRESETS[preset].note) lines.push(`  ${P.PRESETS[preset].note}`);
    // 和 Persona 一样:还没有默认时,第一个加进来的提供方成为默认
    if (!cfg.models.default) {
      cfg.models.default = { provider: name, model: conn.defaultModel || null };
      lines.push(`已设为默认(models.default)。其余用途都跟随它,单独改用: ebd model <用途> <提供方> [模型]`);
    }
    if (!["cli", "acp"].includes(conn.api) && !conn.defaultModel) lines.push(`还没有默认模型:ebd provider models ${name} 看有哪些,再 ebd model default ${name} <模型>`);
    return { lines, changed: true };
  }

  if (sub === "rm") {
    const f = parseFlags(rest);
    const name = f._[0];
    if (!cfg.providers[name]) throw new Error(`没有提供方 ${name}`);
    const used = boundTo(cfg, name);
    if (used.length && !f.force) throw new Error(`${name} 正被 ${used.join(", ")} 使用;先 ebd model <用途> 换掉,或加 --force 一起解除绑定`);
    delete cfg.providers[name];
    for (const k of used) delete cfg.models[k];
    return { lines: [`已删除 ${name}${used.length ? `,并解除了 ${used.join(", ")} 的绑定` : ""}`], changed: true };
  }

  if (sub === "models") {
    const f = parseFlags(rest);
    const name = f._[0];
    const conn = cfg.providers[name];
    if (!conn) throw new Error(`没有提供方 ${name}`);
    const ids = P.listModels(name, conn, timeoutFor(cfg, conn));
    const lines = [`${name} 有 ${ids.length} 个模型:`, ...ids.map(id => "  " + id)];
    if (f.save) {
      conn.models = ids;
      lines.push("已存进配置(ebd provider 里显示)。");
      return { lines, changed: true };
    }
    return { lines };
  }

  if (sub === "test") {
    const f = parseFlags(rest);
    const name = f._[0];
    const conn = cfg.providers[name];
    if (!conn) throw new Error(`没有提供方 ${name}`);
    // 没给 --model 时:提供方默认 → 绑定里用到它的模型(default 优先)→ 已知列表第一个
    const bound = ["default", ...P.PURPOSES].map(k => (cfg.models || {})[k]).find(b => b && b.provider === name && b.model);
    const model = f.model || conn.defaultModel || (bound && bound.model) || (Array.isArray(conn.models) && conn.models[0]) || null;
    const now = opts.now || Date.now;
    const t0 = now();
    const reply = P.callConnection(name, conn, model, "Reply with exactly the word: ok", timeoutFor(cfg, conn));
    return { lines: [`✅ ${name}${model ? " / " + model : ""} 可用,${now() - t0}ms,回复: ${reply.slice(0, 80)}`] };
  }

  throw new Error(`未知子命令 ${sub}。可用: list | presets | add | rm | models | test`);
}

function cmdModel(cfg, args) {
  cfg.models = cfg.models || {};
  const f = parseFlags(args);
  const [purpose, provider, model] = f._;
  if (!purpose) return { lines: ["用途绑定:", ...bindingLines(cfg), "", PURPOSE_HELP, "设置: ebd model <用途> <提供方> [模型]    跟随上一级: ebd model <用途> --follow"] };
  if (purpose !== "default" && !P.PURPOSES.includes(purpose)) throw new Error(`未知用途 ${purpose}。${PURPOSE_HELP}`);
  if (f.follow) {
    delete cfg.models[purpose];
    return { lines: [`${purpose} 改为跟随上一级:`, ...bindingLines(cfg)], changed: true };
  }
  if (!provider) throw new Error("用法: ebd model <用途> <提供方> [模型]");
  const conn = (cfg.providers || {})[provider];
  if (!conn) throw new Error(`没有提供方 ${provider}(ebd provider 查看,ebd provider add 添加)`);
  cfg.models[purpose] = { provider, model: model || null };
  const lines = [`${purpose} → ${provider}${model ? " / " + model : conn.defaultModel ? ` / ${conn.defaultModel}(提供方默认)` : ""}`];
  // 和 Persona 一样允许直接输入模型 ID,只提醒,不拦
  if (model && Array.isArray(conn.models) && conn.models.length && !conn.models.includes(model)) {
    lines.push(`注意:${model} 不在 ${provider} 已知的模型列表里(ebd provider models ${provider} 刷新),仍按你输入的使用。`);
  }
  if (!model && !conn.defaultModel && !["cli", "acp"].includes(conn.api)) lines.push(`⚠️ ${provider} 没有默认模型,调用会失败;请给出模型名。`);
  return { lines, changed: true };
}

module.exports = { cmdProvider, cmdModel, parseFlags, LEGACY, maskKey };
