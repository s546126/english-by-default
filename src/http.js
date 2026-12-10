// 同步 HTTP:spawnSync 拉起 curl(原因见 llm.js 开头)。llm / providers / judge 共用。
const { spawnSync } = require("child_process");

function parseJSONBody(stdout) {
  let json;
  try {
    json = JSON.parse(stdout);
  } catch (_) {
    throw new Error("LLM endpoint returned non-JSON: " + stdout.slice(0, 300));
  }
  if (json && json.error) throw new Error("LLM API error: " + JSON.stringify(json.error).slice(0, 300));
  return json;
}

// body 走 stdin(--data-binary @-)而不是 argv:prompt 可能很长,拼进命令行
// 参数有 ARG_MAX 限制,真实场景下贴一大段代码进去很容易炸。header(含 key)
// 走 argv 是接受的风险 —— 跟 command 模式下 prompt 本身出现在 argv 里是同一
// 威胁模型,这是个本地个人工具,不是要扛企业级密钥托管。
function curlPostJSON(url, headers, bodyObj, timeoutMs) {
  // --max-time 接受小数秒:判官的超时预算是毫秒级,不能向上取整成整秒
  const args = ["-sS", "--max-time", String(timeoutMs / 1000), "-X", "POST", url];
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  args.push("-H", "Content-Type: application/json", "--data-binary", "@-");
  const res = spawnSync("curl", args, { input: JSON.stringify(bodyObj), encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`curl exited ${res.status}: ${(res.stderr || "").slice(0, 300)}`);
  return parseJSONBody(res.stdout);
}

function curlGetJSON(url, headers, timeoutMs) {
  const args = ["-sS", "--max-time", String(timeoutMs / 1000), url];
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  const res = spawnSync("curl", args, { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`curl exited ${res.status}: ${(res.stderr || "").slice(0, 300)}`);
  return parseJSONBody(res.stdout);
}

module.exports = { curlPostJSON, curlGetJSON };
