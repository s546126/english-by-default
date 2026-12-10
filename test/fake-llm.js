#!/usr/bin/env node
// 测试桩:按 prompt 特征返回固定结果,避免真实 LLM 调用
const prompt = process.argv[process.argv.length - 1] || "";

if (prompt.includes('"equivalent"')) {
  // judgeEquivalence:包含 FAILWORD 时判不一致
  if (prompt.includes("FAILWORD")) {
    console.log(JSON.stringify({ equivalent: false, score: 40, hint: "缺了关键细节", natural: true, naturalScore: 82, naturalHint: "" }));
  } else {
    console.log(JSON.stringify({ equivalent: true, score: 95, hint: "", natural: false, naturalScore: 55, naturalHint: "Please refactor this function." }));
  }
} else if (prompt.includes("student tried to rewrite")) {
  // judge.js refine:第二阶段只补没过线的部分
  const out = {};
  if (prompt.includes('"hint"')) out.hint = "漏了测试的要求";
  if (prompt.includes('"naturalHint"')) out.naturalHint = "Please also add tests for it.";
  console.log(JSON.stringify(out));
} else if (prompt.includes("recall exercise")) {
  // 学生答案含 BADJSON 时模拟模型输出非 JSON,用来测打分失败不崩
  if (prompt.includes("BADJSON")) {
    console.log("sorry, I cannot grade this");
    process.exit(0);
  }
  console.log(JSON.stringify({ score: 88, feedback: "good", better: "" }));
} else if (prompt.includes("Feynman")) {
  if (prompt.includes("BADJSON")) {
    console.log("{ this is not valid json }");
    process.exit(0);
  }
  console.log(JSON.stringify({ score: 80, gaps: "none", simpler: "say it plainly", question: "why?" }));
} else if (prompt.startsWith("Translate")) {
  console.log("Please refactor this function to be more readable");
} else {
  console.log("ok");
}
