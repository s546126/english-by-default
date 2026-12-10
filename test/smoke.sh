#!/usr/bin/env bash
# 冒烟测试:用 fake-llm 走一遍 阻断 → 重写失败 → giveup / 重写成功 → 入队 的完整链路
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export EBD_HOME="$(mktemp -d)"
trap 'rm -rf "$EBD_HOME"' EXIT

mkdir -p "$EBD_HOME"
cat > "$EBD_HOME/config.json" <<EOF
{ "mode": "block", "llm": { "command": ["node", "$ROOT/test/fake-llm.js"] } }
EOF

hook() {
  printf '%s' "$1" | node "$ROOT/hooks/claude-code-hook.js"
}

fail() { echo "FAIL: $1" >&2; exit 1; }

# 1. 非英文 → 阻断
out=$(hook '{"session_id":"s1","prompt":"帮我重构这个函数"}')
echo "$out" | grep -q '"decision":"block"' || fail "非英文应被阻断: $out"

# 2. 英文重写但语义不一致 → 继续阻断
out=$(hook '{"session_id":"s1","prompt":"FAILWORD something else entirely"}')
echo "$out" | grep -q '"decision":"block"' || fail "语义不一致应继续阻断: $out"

# 3. 英文重写语义一致 → 放行 + 入队
out=$(hook '{"session_id":"s1","prompt":"please refactor this function"}')
echo "$out" | grep -q '"decision":"block"' && fail "语义一致应放行: $out"
grep -q '"mode":"rewrite"' "$EBD_HOME/queue.jsonl" || fail "重写成功应入队"
grep '"mode":"rewrite"' "$EBD_HOME/queue.jsonl" | grep -q '"natural":false' || fail "重写入队应带上判定一并返回的地道度"
grep '"mode":"rewrite"' "$EBD_HOME/queue.jsonl" | grep -q '"accuracy":95,"naturalScore":55' || fail "重写入队应带上准确性/地道性两个分数"
grep '"mode":"rewrite"' "$EBD_HOME/queue.jsonl" | grep -q '"rounds":\[{"text":"FAILWORD' || fail "重写入队应带上每一轮的记录(含失败的那轮)"
echo "$out" | grep -q '准确性 95 · 地道性 55' || fail "放行消息应显示两个分数: $out"
echo "$out" | grep -q '更地道的说法: Please refactor this function.' || fail "不够地道时应给出更地道的说法: $out"

# 4. giveup 流程:阻断后放弃 → 给英文并放行
hook '{"session_id":"s2","prompt":"帮我写一个排序算法"}' > /dev/null
out=$(hook '{"session_id":"s2","prompt":"giveup"}')
echo "$out" | grep -q 'English translation' || fail "giveup 应注入英文翻译: $out"
grep -q '"mode":"giveup"' "$EBD_HOME/queue.jsonl" || fail "giveup 应入队"

# 5. 紧急词 → 跳过阻断
out=$(hook '{"session_id":"s3","prompt":"紧急:线上挂了快看看"}')
echo "$out" | grep -q '"decision":"block"' && fail "紧急词应放行: $out"
grep -q '"skipped":true' "$EBD_HOME/queue.jsonl" || fail "紧急放行应记录"

# 6. 纯英文 → 直接放行且不记录
before=$(wc -l < "$EBD_HOME/queue.jsonl")
hook '{"session_id":"s4","prompt":"just a normal english prompt"}' > /dev/null
after=$(wc -l < "$EBD_HOME/queue.jsonl")
[ "$before" = "$after" ] || fail "纯英文不应入队"

# 7. warn 模式 → 放行 + 注入英文上下文
cat > "$EBD_HOME/config.json" <<EOF
{ "mode": "warn", "llm": { "command": ["node", "$ROOT/test/fake-llm.js"] } }
EOF
out=$(hook '{"session_id":"s5","prompt":"帮我写个爬虫"}')
echo "$out" | grep -q 'additionalContext' || fail "warn 模式应注入英文上下文: $out"
echo "$out" | grep -q 'for reference only' || fail "warn 上下文应声明仅供参考、原文为准: $out"

# 8. log 模式 → 放行,不注入上下文,english 记 null(懒翻译)
cat > "$EBD_HOME/config.json" <<EOF2
{ "mode": "log", "llm": { "command": ["node", "$ROOT/test/fake-llm.js"] } }
EOF2
out=$(hook '{"session_id":"s6","prompt":"帮我写个日志模式测试"}')
echo "$out" | grep -q 'additionalContext' && fail "log 模式不应注入上下文: $out"
grep '帮我写个日志模式测试' "$EBD_HOME/queue.jsonl" | grep -q '"english":null' || fail "log 模式应入队且 english 为 null"

# 9. block 模式下 pending:斜杠命令透传、cancel 取消
cat > "$EBD_HOME/config.json" <<EOF2
{ "mode": "block", "llm": { "command": ["node", "$ROOT/test/fake-llm.js"] } }
EOF2
hook '{"session_id":"s7","prompt":"帮我加一个缓存"}' > /dev/null
out=$(hook '{"session_id":"s7","prompt":"/help"}')
echo "$out" | grep -q '"decision":"block"' && fail "pending 态下斜杠命令应放行: $out"
out=$(hook '{"session_id":"s7","prompt":"取消"}')
echo "$out" | grep -q '"decision":"block"' || fail "cancel 应 block 并提示: $out"
echo "$out" | grep -q '已取消' || fail "cancel 应提示已取消: $out"
out=$(hook '{"session_id":"s7","prompt":"just a normal english prompt"}')
echo "$out" | grep -q '"decision":"block"' && fail "取消后新英文 prompt 应放行: $out"

# 10. 复习打分时 LLM 返回非 JSON → 打印"打分失败，跳过"而不是崩溃
printf 'BADJSON attempt\n' | node "$ROOT/bin/ebd.js" quiz 1 > "$EBD_HOME/quiz.out" 2>&1 || fail "打分失败不应让 quiz 崩溃: $(cat "$EBD_HOME/quiz.out")"
grep -q '打分失败，跳过' "$EBD_HOME/quiz.out" || fail "应提示打分失败跳过: $(cat "$EBD_HOME/quiz.out")"
grep -q '抽查结束' "$EBD_HOME/quiz.out" || fail "打分失败后应继续走完抽查: $(cat "$EBD_HOME/quiz.out")"

printf 'BADJSON explanation\n' | node "$ROOT/bin/ebd.js" feynman > "$EBD_HOME/feynman.out" 2>&1 || fail "费曼打分失败不应崩溃: $(cat "$EBD_HOME/feynman.out")"
grep -q '打分失败，跳过' "$EBD_HOME/feynman.out" || fail "费曼应提示打分失败跳过: $(cat "$EBD_HOME/feynman.out")"

# 11. provider --key:提示改用 --key-env,config.json 权限 0600
out=$(node "$ROOT/bin/ebd.js" provider openai --key sk-test-123456789)
echo "$out" | grep -q -- '--key-env' || fail "--key 应提示改用 --key-env: $out"
perm=$(node -e 'console.log((require("fs").statSync(process.argv[1]).mode & 0o777).toString(8))' "$EBD_HOME/config.json")
[ "$perm" = "600" ] || fail "config.json 权限应为 600,实际 $perm"

# 8. systemone 判官(本地桩服务):阻断 → FAILWORD 继续拦且带 llm 提示 → 正常重写放行
node "$ROOT/test/fake-systemone.js" > "$EBD_HOME/fake-systemone.out" &
fake_pid=$!
trap 'kill $fake_pid 2>/dev/null; rm -rf "$EBD_HOME"' EXIT
for _ in $(seq 50); do grep -q READY "$EBD_HOME/fake-systemone.out" 2>/dev/null && break; sleep 0.1; done
port=$(sed -n 's/READY //p' "$EBD_HOME/fake-systemone.out")
[ -n "$port" ] || fail "fake-systemone 没有启动"
cat > "$EBD_HOME/config.json" <<EOF
{ "mode": "block", "llm": { "command": ["node", "$ROOT/test/fake-llm.js"] },
  "judge": { "provider": "systemone", "baseUrl": "http://127.0.0.1:$port", "model": "laya", "apiKey": "local" } }
EOF
hook '{"session_id":"s6","prompt":"帮我重构这个函数并补上测试"}' > /dev/null
out=$(hook '{"session_id":"s6","prompt":"FAILWORD refactor it"}')
echo "$out" | grep -q '"decision":"block"' || fail "systemone 判不一致应继续阻断: $out"
echo "$out" | grep -q '漏了测试的要求' || fail "systemone 判不一致应带 llm 生成的提示: $out"
out=$(hook '{"session_id":"s6","prompt":"refactor this function and add tests"}')
echo "$out" | grep -q '"decision":"block"' && fail "systemone 判一致应放行: $out"
echo "$out" | grep -q '准确性 93 · 地道性 81' || fail "放行消息应显示 systemone 的两个分数: $out"

# 侧边栏数据:每轮判定都记进 turns.jsonl,systemone 那轮带 via
[ -f "$EBD_HOME/turns.jsonl" ] || fail "turns.jsonl 应存在"
grep -q '"via":"systemone"' "$EBD_HOME/turns.jsonl" || fail "turns.jsonl 应记录 systemone 那轮: $(cat "$EBD_HOME/turns.jsonl")"
grep -q '"passed":false' "$EBD_HOME/turns.jsonl" || fail "turns.jsonl 应记录没通过的轮次"
grep -q '"sessionId":"s6"' "$EBD_HOME/turns.jsonl" || fail "turns.jsonl 应带 session id,侧边栏按它过滤"

echo "ALL SMOKE TESTS PASSED"
