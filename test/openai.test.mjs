import test from "node:test";
import assert from "node:assert/strict";
import { createOpenAIBrain, parseJsonReply } from "../src/brains/openai.mjs";
import { ROLES } from "../src/team.mjs";

function reply(content, usage) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }],
      ...(usage ? { usage } : {}),
    }),
  };
}

function fakeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

const STEP = { id: "s1", title: "读文档", role: "researcher", prompt: "读 README 并总结", dependsOn: [] };

test("parseJsonReply 解析纯 JSON、```json 围栏与前后夹带文字的 JSON", () => {
  assert.deepEqual(parseJsonReply('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonReply('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseJsonReply('好的，结果如下：\n{"a":3}\n希望有帮助'), { a: 3 });
  assert.throws(() => parseJsonReply("not json"), /不是合法 JSON/);
  assert.throws(() => parseJsonReply(""), /为空/);
});

test("缺少 API Key 时创建 brain 直接报错", () => {
  assert.throws(() => createOpenAIBrain({ apiKey: "" }), /AGENT_TEAM_API_KEY/);
});

test("plan：发送 OpenAI 兼容请求并映射 usage", async () => {
  const payload = { steps: [STEP] };
  const { fetchImpl, calls } = fakeFetch([reply(payload, { prompt_tokens: 11, completion_tokens: 7 })]);
  const brain = createOpenAIBrain({ apiKey: "k-test", baseUrl: "https://llm.example/v1/", model: "demo-model", fetchImpl });
  const out = await brain.plan({ goal: "核查固件" });

  assert.deepEqual(out.steps, [STEP]);
  assert.deepEqual(out.usage, { inputTokens: 11, outputTokens: 7 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://llm.example/v1/chat/completions");
  assert.equal(calls[0].init.headers.authorization, "Bearer k-test");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.equal(calls[0].body.model, "demo-model");
  assert.equal(calls[0].body.temperature, 0);
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
  assert.equal(calls[0].body.messages[0].role, "system");
  assert.match(calls[0].body.messages[0].content, /researcher/);
  assert.match(calls[0].body.messages[0].content, /orchestrator|Lead|主智能体/);
  assert.match(calls[0].body.messages[1].content, /核查固件/);
});

test("act：把角色、工具授权、上游结果与工具观察都放进提示词", async () => {
  const { fetchImpl, calls } = fakeFetch([
    reply({ type: "final", summary: "摘要", text: "详细结论" }, { prompt_tokens: 20, completion_tokens: 5 }),
  ]);
  const brain = createOpenAIBrain({ apiKey: "k", fetchImpl });
  const out = await brain.act({
    goal: "总目标",
    role: ROLES.researcher,
    step: STEP,
    upstream: [{ id: "s0", role: "researcher", summary: "UPSTREAM_SUMMARY", text: "UPSTREAM_TEXT" }],
    transcript: [{ tool: "read_file", args: { path: "README.md" }, ok: true, output: "OBSERVED_CONTENT" }],
  });
  assert.equal(out.type, "final");
  assert.equal(out.text, "详细结论");
  assert.deepEqual(out.usage, { inputTokens: 20, outputTokens: 5 });

  const system = calls[0].body.messages[0].content;
  const user = calls[0].body.messages[1].content;
  assert.match(system, /只能使用这些工具：list_dir、read_file、search/);
  assert.match(user, /UPSTREAM_SUMMARY/);
  assert.match(user, /UPSTREAM_TEXT/);
  assert.match(user, /read_file/);
  assert.match(user, /OBSERVED_CONTENT/);
  assert.match(user, /读 README 并总结/);
});

test("act：模型返回 tool 决策时原样透传工具名与参数", async () => {
  const { fetchImpl } = fakeFetch([reply({ type: "tool", tool: "read_file", args: { path: "README.md" }, reason: "看说明" })]);
  const brain = createOpenAIBrain({ apiKey: "k", fetchImpl });
  const out = await brain.act({ goal: "g", role: ROLES.code_auditor, step: STEP, upstream: [], transcript: [] });
  assert.deepEqual(
    { type: out.type, tool: out.tool, args: out.args },
    { type: "tool", tool: "read_file", args: { path: "README.md" } },
  );
});

test("模型返回非法 JSON 时会带着纠正提示重试一次", async () => {
  const { fetchImpl, calls } = fakeFetch([reply("这不是 JSON"), reply({ steps: [STEP] }, { prompt_tokens: 3, completion_tokens: 4 })]);
  const brain = createOpenAIBrain({ apiKey: "k", fetchImpl, retries: 1 });
  const out = await brain.plan({ goal: "g" });
  assert.deepEqual(out.steps, [STEP]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.messages.length, 3);
  assert.match(calls[1].body.messages[2].content, /只输出一个合法 JSON/);
});

test("HTTP 429/5xx 会重试，HTTP 4xx 立即失败", async () => {
  const failing = { ok: false, status: 503, text: async () => "upstream down" };
  const okResp = reply({ report: "# ok" }, { prompt_tokens: 1, completion_tokens: 1 });
  const first = fakeFetch([failing, okResp]);
  const brain1 = createOpenAIBrain({ apiKey: "k", fetchImpl: first.fetchImpl, retries: 1 });
  const out = await brain1.synthesize({ goal: "g", steps: [STEP], results: new Map() });
  assert.equal(out.report, "# ok");
  assert.equal(first.calls.length, 2);

  const bad = { ok: false, status: 400, text: async () => "bad request detail" };
  const second = fakeFetch([bad, okResp]);
  const brain2 = createOpenAIBrain({ apiKey: "k", fetchImpl: second.fetchImpl, retries: 2 });
  await assert.rejects(() => brain2.plan({ goal: "g" }), /HTTP 400.*bad request detail/);
  assert.equal(second.calls.length, 1);
});

test("模型不返回 usage 时用字符数估算 token", async () => {
  const { fetchImpl } = fakeFetch([reply({ report: "# ok" })]);
  const brain = createOpenAIBrain({ apiKey: "k", fetchImpl });
  const out = await brain.synthesize({ goal: "g", steps: [], results: new Map() });
  assert.ok(out.usage.inputTokens > 0);
  assert.ok(out.usage.outputTokens > 0);
});

test("synthesize：请求体包含每个子智能体的状态与结论，失败任务如实标注", async () => {
  const { fetchImpl, calls } = fakeFetch([reply({ report: "# 最终报告" }, { prompt_tokens: 9, completion_tokens: 8 })]);
  const brain = createOpenAIBrain({ apiKey: "k", fetchImpl });
  const results = new Map([
    ["s1", { id: "s1", ok: true, summary: "S1 摘要", text: "S1 正文" }],
    ["s2", { id: "s2", ok: false, skipped: true, error: "前置步骤未成功" }],
  ]);
  const steps = [STEP, { id: "s2", title: "被跳过", role: "test_planner", prompt: "p", dependsOn: ["s1"] }];
  const out = await brain.synthesize({ goal: "目标", steps, results });
  assert.equal(out.report, "# 最终报告");
  assert.deepEqual(out.usage, { inputTokens: 9, outputTokens: 8 });
  const user = calls[0].body.messages[1].content;
  assert.match(user, /S1 摘要/);
  assert.match(user, /S1 正文/);
  assert.match(user, /未完成（前置步骤未成功）/);
  assert.match(calls[0].body.messages[0].content, /结论摘要/);
});

test("连接错误（fetch 抛异常）向外传播，由编排层重试/降级", async () => {
  const { fetchImpl } = fakeFetch([new TypeError("fetch failed")]);
  const brain = createOpenAIBrain({ apiKey: "k", fetchImpl, retries: 0 });
  await assert.rejects(() => brain.plan({ goal: "g" }), /fetch failed/);
});
