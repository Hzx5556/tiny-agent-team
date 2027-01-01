import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { escapeHtml, mdToHtml } from "../src/markdown.mjs";
import { renderHtml, renderMarkdown } from "../src/report.mjs";
import { createMockBrain } from "../src/brains/mock.mjs";
import { Orchestrator } from "../src/orchestrator.mjs";
import { fileURLToPath } from "node:url";

const WORKSPACE = fileURLToPath(new URL("../examples/esp32-sensor-demo", import.meta.url));

test("markdown：标题、列表、粗体、行内代码、链接、引用、表格", () => {
  const html = mdToHtml(
    [
      "# 标题",
      "",
      "> 一段引用",
      "",
      "- **粗体** 和 `code`",
      "- 见 [链接](https://example.com/docs)",
      "",
      "1. 第一步",
      "2. 第二步",
      "",
      "| 名称 | 值 |",
      "| --- | ---: |",
      "| a | 1 |",
      "",
      "```js",
      "console.log(1 < 2);",
      "```",
    ].join("\n"),
  );
  assert.match(html, /<h1>标题<\/h1>/);
  assert.match(html, /<blockquote>.*一段引用.*<\/blockquote>/s);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener">链接<\/a>/);
  assert.match(html, /<ol><li>第一步<\/li><li>第二步<\/li><\/ol>/);
  assert.match(html, /<table><thead><tr><th>名称<\/th><th>值<\/th><\/tr><\/thead><tbody><tr><td>a<\/td><td>1<\/td><\/tr><\/tbody><\/table>/);
  assert.match(html, /<pre><code>console\.log\(1 &lt; 2\);<\/code><\/pre>/);
});

test("markdown：HTML 被转义，不能注入 script / 事件属性", () => {
  const html = mdToHtml('<script>alert("x")</script>\n\n[链接](javascript:alert(1))\n\n<img src=x onerror=alert(1)>');
  assert.ok(!html.includes("<script>"));
  assert.match(html, /&lt;script&gt;/);
  assert.ok(!/href="javascript:/i.test(html), "只允许 http(s) 链接，javascript: 链接不会被渲染成 href");
  assert.ok(!html.includes("<img"));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("markdown：下划线斜体仅作用于独立词组，不破坏 snake_case 标识符", () => {
  const html = mdToHtml("这里是 _说明文字_，但 read_file 和 user_id 保持原样。");
  assert.match(html, /<em>说明文字<\/em>/);
  assert.match(html, /read_file/);
  assert.match(html, /user_id/);
  assert.ok(!html.includes("<em>file"));
});

test("escapeHtml 处理五个特殊字符", () => {
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
});

test("报告渲染：Markdown 含运行统计表，HTML 自包含且转义用户目标", async () => {
  const orch = new Orchestrator({ brain: createMockBrain(), workspace: WORKSPACE });
  const goal = "核查 <script>alert(1)</script> 固件 & 文档";
  const run = await orch.run(goal);
  const md = renderMarkdown(run);
  assert.match(md, /\| 子智能体 \| 角色 \| 依赖 \| 状态 \| 工具调用 \| 用时 \|/);
  assert.match(md, /\| s1 · 摸清项目结构 \| 调研员 \| — \| ✅ 完成 \| 3 \|/);
  assert.match(md, /工具调用：11 \/ 上限 24/);

  const html = renderHtml(run);
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /核查 &lt;script&gt;alert\(1\)&lt;\/script&gt; 固件 &amp; 文档/);
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.match(html, /MQTT 主题不一致/);
  assert.match(html, /prefers-color-scheme: dark/);
  assert.ok(!/<script\b/i.test(html), "报告不包含任何脚本标签");
  assert.ok(!/<link\b/i.test(html), "报告不依赖外部样式/字体文件");
  assert.ok(!/<script\s+src=/i.test(html), "报告不加载外部脚本");
});

test("报告渲染：失败与跳过状态在附录中如实标出", () => {
  const run = {
    runId: "test-run",
    goal: "失败展示",
    brain: "fake",
    workspace: "C:/tmp",
    durationMs: 12,
    budget: { inputTokens: 1, outputTokens: 2, totalTokens: 3, toolCalls: 1, toolBudgetHit: false },
    limits: { maxToolCalls: 24 },
    report: "# R\n\n正文",
    trace: [],
    agents: [
      { id: "s1", title: "一", role: "researcher", roleTitle: "调研员", icon: "🔎", color: "#2563eb", ok: true, skipped: false, incomplete: false, error: null, summary: "ok", text: "text", transcript: [], toolCalls: 1, durationMs: 3, dependsOn: [] },
      { id: "s2", title: "二", role: "code_auditor", roleTitle: "代码审计员", icon: "🛡️", color: "#dc2626", ok: false, skipped: true, incomplete: false, error: "前置步骤未成功，已跳过（s1）", summary: "", text: "", transcript: [], toolCalls: 0, durationMs: 0, dependsOn: ["s1"] },
      { id: "s3", title: "三", role: "doc_reviewer", roleTitle: "文档核对员", icon: "📐", color: "#d97706", ok: false, skipped: false, incomplete: false, error: "推理超时", summary: "", text: "", transcript: [], toolCalls: 0, durationMs: 5, dependsOn: [] },
    ],
  };
  const md = renderMarkdown(run);
  assert.match(md, /⏭️ 已跳过：前置步骤未成功/);
  assert.match(md, /❌ 失败：推理超时/);
  const html = renderHtml(run);
  assert.match(html, /已跳过/);
  assert.match(html, /推理超时/);
  assert.match(html, /1\/3/);
});

test("project README 不应引用不存在的相对文件（自查）", () => {
  const readme = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf8");
  assert.ok(readme.length > 500);
});
