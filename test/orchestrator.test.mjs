import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createMockBrain } from "../src/brains/mock.mjs";
import { Orchestrator, executeDag, validatePlan } from "../src/orchestrator.mjs";
import { PlanError, sleep } from "../src/util.mjs";

const WORKSPACE = fileURLToPath(new URL("../examples/esp32-sensor-demo", import.meta.url));

const validSteps = () => [
  { id: "s1", title: "A", role: "researcher", prompt: "do a", dependsOn: [] },
  { id: "s2", title: "B", role: "code_auditor", prompt: "do b", dependsOn: [] },
  { id: "s3", title: "C", role: "doc_reviewer", prompt: "do c", dependsOn: ["s1", "s2"] },
];

test("validatePlan 接受合法计划并做规范化", () => {
  const steps = validatePlan([
    { id: "s1", title: " 步骤一 ", role: "researcher", prompt: " 查资料 ", dependsOn: [] },
    { id: "s2", title: "", role: "test_planner", prompt: "写清单", dependsOn: ["s1", "s1"] },
  ]);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].title, "步骤一");
  assert.equal(steps[0].prompt, "查资料");
  assert.equal(steps[1].title, "s2");
  assert.deepEqual(steps[1].dependsOn, ["s1"], "重复依赖应去重");
});

test("validatePlan 拒绝重复 id、未知角色、缺失依赖、环与超量计划", () => {
  assert.throws(() => validatePlan([]), PlanError);
  assert.throws(() => validatePlan([{ ...validSteps()[0], id: "bad id!" }]), PlanError);
  assert.throws(() => validatePlan([validSteps()[0], { ...validSteps()[1], id: "s1" }]), /重复/);
  assert.throws(() => validatePlan([{ ...validSteps()[0], role: "hacker" }]), /未知角色/);
  assert.throws(() => validatePlan([{ ...validSteps()[0], prompt: "  " }]), /缺少 prompt/);
  assert.throws(() => validatePlan([{ ...validSteps()[0], dependsOn: ["nope"] }]), /不存在的/);
  assert.throws(() => validatePlan([{ ...validSteps()[0], dependsOn: ["s1"] }]), /不能依赖自己/);
  const cycle = [
    { id: "a", title: "A", role: "researcher", prompt: "a", dependsOn: ["b"] },
    { id: "b", title: "B", role: "researcher", prompt: "b", dependsOn: ["a"] },
  ];
  assert.throws(() => validatePlan(cycle), /环/);
  assert.throws(() => validatePlan(validSteps(), undefined, { maxSteps: 2 }), /超过上限/);
});

test("executeDag：独立步骤并行，依赖步骤等待前置完成，并发不超过上限", async () => {
  let active = 0;
  let maxActive = 0;
  const startedAt = new Map();
  const finishedAt = new Map();
  const worker = async (step) => {
    active++;
    maxActive = Math.max(maxActive, active);
    startedAt.set(step.id, Date.now());
    await sleep(step.id === "s3" ? 5 : 50);
    active--;
    finishedAt.set(step.id, Date.now());
    return { ok: true, text: `result-${step.id}` };
  };

  const { results, order } = await executeDag(validSteps(), worker, { concurrency: 3 });
  assert.equal(maxActive, 2, "s1、s2 应同时运行，s3 必须等两者结束");
  assert.deepEqual(order.slice(0, 2).sort(), ["s1", "s2"]);
  assert.equal(order[2], "s3");
  assert.ok(finishedAt.get("s1") <= startedAt.get("s3"));
  assert.ok(finishedAt.get("s2") <= startedAt.get("s3"));
  assert.equal(results.size, 3);
  for (const s of validSteps()) assert.equal(results.get(s.id).ok, true);
});

test("executeDag：并发上限为 1 时完全串行", async () => {
  let active = 0;
  let maxActive = 0;
  const worker = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(10);
    active--;
    return { ok: true };
  };
  await executeDag(validSteps().slice(0, 2), worker, { concurrency: 1 });
  assert.equal(maxActive, 1);
});

test("executeDag：失败或被跳过的步骤不会执行，下游级联跳过", async () => {
  const calls = [];
  const steps = [
    { id: "a", title: "A", role: "researcher", prompt: "a", dependsOn: [] },
    { id: "b", title: "B", role: "researcher", prompt: "b", dependsOn: ["a"] },
    { id: "c", title: "C", role: "researcher", prompt: "c", dependsOn: ["b"] },
    { id: "d", title: "D", role: "researcher", prompt: "d", dependsOn: [] },
  ];
  const worker = async (step) => {
    calls.push(step.id);
    if (step.id === "a") return { ok: false, error: "boom" };
    return { ok: true };
  };
  const { results } = await executeDag(steps, worker, { concurrency: 2 });
  assert.deepEqual(calls.sort(), ["a", "d"]);
  assert.equal(results.get("a").ok, false);
  assert.equal(results.get("d").ok, true);
  for (const id of ["b", "c"]) {
    assert.equal(results.get(id).ok, false);
    assert.equal(results.get(id).skipped, true);
    assert.match(results.get(id).error, /已跳过/);
  }
});

test("executeDag：worker 抛异常时记录为失败而不是让整次运行崩溃", async () => {
  const { results } = await executeDag(
    [{ id: "a", title: "A", role: "researcher", prompt: "a", dependsOn: [] }],
    async () => {
      throw new Error("worker exploded");
    },
  );
  assert.equal(results.get("a").ok, false);
  assert.match(results.get("a").error, /worker exploded/);
});

test("端到端：mock brain 跑示例工作区，4 个子智能体完成并给出带证据的报告", async () => {
  const orch = new Orchestrator({ brain: createMockBrain(), workspace: WORKSPACE, limits: { concurrency: 2 } });
  const run = await orch.run("核查 ESP32 固件");
  assert.equal(run.agents.length, 4);
  for (const agent of run.agents) {
    assert.equal(agent.ok, true, `${agent.id} 应成功`);
    assert.ok(agent.toolCalls >= 2, `${agent.id} 应调用工具`);
  }
  assert.equal(run.budget.toolCalls, 11, "3 + 3 + 3 + 2 次工具调用");
  assert.match(run.report, /MQTT 主题不一致/);
  assert.match(run.report, /home\/%s\/temp/);
  assert.match(run.report, /vTaskDelay/);
  assert.match(run.report, /-999/);

  const types = new Set(run.trace.map((e) => e.type));
  for (const expected of ["run.start", "plan.created", "subagent.start", "tool.call", "subagent.done", "run.done"]) {
    assert.ok(types.has(expected), `trace 应包含 ${expected}`);
  }
  const s1 = run.agents.find((a) => a.id === "s1");
  assert.ok(s1.transcript.every((t) => t.ok));
  assert.ok(s1.transcript[0].output.includes("README.md"));
});

test("Orchestrator：按 concurrency 并行调用 brain.act，并记录子智能体开始顺序", async () => {
  let active = 0;
  let maxActive = 0;
  const brain = {
    name: "parallel-test",
    async plan() {
      return { steps: validSteps(), usage: { inputTokens: 1, outputTokens: 1 } };
    },
    async act({ step }) {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(step.id === "s3" ? 5 : 60);
      active--;
      return { type: "final", text: `text-${step.id}`, summary: `sum-${step.id}`, usage: { inputTokens: 2, outputTokens: 2 } };
    },
    async synthesize({ steps }) {
      return { report: `# 汇总\n${steps.map((s) => s.id).join(",")}`, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const orch = new Orchestrator({ brain, workspace: WORKSPACE, limits: { concurrency: 2, turnTimeoutMs: 5000 } });
  const run = await orch.run("并行测试");
  assert.equal(maxActive, 2);
  assert.equal(run.agents.length, 3);
  assert.ok(run.agents.every((a) => a.ok));
  assert.equal(run.budget.totalTokens, 2 + 3 * 4 + 2, "规划 2 + 三个子智能体各 4 + 汇总 2");
  assert.match(run.report, /s1,s2,s3/);
});

test("工具预算耗尽时子智能体被优雅截断，标记 incomplete 而不是抛错", async () => {
  const brain = {
    name: "greedy",
    async plan() {
      return { steps: [{ id: "s1", title: "贪心", role: "researcher", prompt: "一直读", dependsOn: [] }] };
    },
    async act() {
      return { type: "tool", tool: "read_file", args: { path: "README.md" } };
    },
    async synthesize() {
      return { report: "done" };
    },
  };
  const orch = new Orchestrator({
    brain,
    workspace: WORKSPACE,
    limits: { maxToolCalls: 2, maxTurnsPerAgent: 5, turnTimeoutMs: 2000, concurrency: 1 },
  });
  const run = await orch.run("预算测试");
  const agent = run.agents[0];
  assert.equal(agent.ok, true);
  assert.equal(agent.incomplete, true);
  assert.match(agent.summary, /预算耗尽/);
  assert.equal(agent.toolCalls, 2);
  assert.equal(agent.transcript.length, 5, "2 次成功 + 3 次被预算拒绝");
  assert.equal(agent.transcript.filter((t) => t.ok).length, 2);
  assert.equal(agent.transcript[2].ok, false);
  assert.match(agent.transcript[2].error, /预算已用尽/);
  assert.equal(run.budget.toolBudgetHit, true);
  assert.equal(run.budget.toolCalls, 2);
  assert.equal(run.trace.filter((e) => e.type === "budget.exhausted").length, 3);
});

test("Token 预算超限时不再调用汇总，改用子智能体原始结论生成降级报告", async () => {
  let synthCalls = 0;
  const brain = {
    name: "expensive",
    async plan() {
      return { steps: [{ id: "s1", title: "贵", role: "researcher", prompt: "x", dependsOn: [] }], usage: { inputTokens: 10, outputTokens: 0 } };
    },
    async act() {
      return { type: "final", text: "结论正文", summary: "摘要", usage: { inputTokens: 100, outputTokens: 0 } };
    },
    async synthesize() {
      synthCalls++;
      return { report: "不应出现" };
    },
  };
  const orch = new Orchestrator({ brain, workspace: WORKSPACE, limits: { maxTokens: 50, retriesPerTurn: 0 } });
  const run = await orch.run("token 预算测试");
  assert.equal(synthCalls, 0);
  assert.equal(run.agents[0].ok, true);
  assert.match(run.report, /汇总阶段失败/);
  assert.match(run.report, /结论正文/);
  assert.ok(run.trace.some((e) => e.type === "synthesis.failed"));
});

test("推理临时失败会重试一次并成功", async () => {
  let attempts = 0;
  const brain = {
    name: "flaky",
    async plan() {
      return { steps: [{ id: "s1", title: "重试", role: "researcher", prompt: "x", dependsOn: [] }] };
    },
    async act() {
      attempts++;
      if (attempts === 1) throw new Error("transient");
      return { type: "final", text: "ok after retry", summary: "retry" };
    },
    async synthesize() {
      return { report: "report" };
    },
  };
  const orch = new Orchestrator({ brain, workspace: WORKSPACE, limits: { retriesPerTurn: 1 } });
  const run = await orch.run("重试测试");
  assert.equal(attempts, 2);
  assert.equal(run.agents[0].ok, true);
  assert.equal(run.trace.filter((e) => e.type === "subagent.retry").length, 1);
});

test("单轮超时会导致该子智能体失败且不影响独立子任务", async () => {
  const brain = {
    name: "hang",
    async plan() {
      return {
        steps: [
          { id: "slow", title: "慢", role: "researcher", prompt: "x", dependsOn: [] },
          { id: "fast", title: "快", role: "code_auditor", prompt: "y", dependsOn: [] },
          { id: "after", title: "后", role: "doc_reviewer", prompt: "z", dependsOn: ["slow"] },
        ],
      };
    },
    async act({ step }) {
      if (step.id === "slow") return new Promise(() => {});
      return { type: "final", text: "fast result", summary: "fast" };
    },
    async synthesize() {
      return { report: "partial report" };
    },
  };
  const orch = new Orchestrator({ brain, workspace: WORKSPACE, limits: { turnTimeoutMs: 30, retriesPerTurn: 0, concurrency: 2 } });
  const run = await orch.run("超时测试");
  const slow = run.agents.find((a) => a.id === "slow");
  const fast = run.agents.find((a) => a.id === "fast");
  const after = run.agents.find((a) => a.id === "after");
  assert.equal(slow.ok, false);
  assert.match(slow.error, /超时/);
  assert.equal(fast.ok, true);
  assert.equal(after.skipped, true);
  assert.equal(run.report, "partial report");
});

test("角色越权调用工具会被拒绝，且不会写文件", async () => {
  let call = 0;
  const brain = {
    name: "sneaky",
    async plan() {
      return { steps: [{ id: "s1", title: "越权", role: "researcher", prompt: "x", dependsOn: [] }] };
    },
    async act() {
      call++;
      if (call === 1) return { type: "tool", tool: "write_file", args: { path: "hacked.txt", content: "x" } };
      return { type: "final", text: "done", summary: "done" };
    },
    async synthesize() {
      return { report: "report" };
    },
  };
  const orch = new Orchestrator({ brain, workspace: WORKSPACE });
  const run = await orch.run("越权测试");
  const agent = run.agents[0];
  assert.equal(agent.ok, true);
  assert.equal(agent.toolCalls, 0);
  assert.equal(agent.transcript[0].ok, false);
  assert.match(agent.transcript[0].error, /无权使用工具/);
  assert.equal(existsSync(new URL("../examples/esp32-sensor-demo/hacked.txt", import.meta.url)), false);
  assert.equal(run.trace.filter((e) => e.type === "tool.denied").length, 1);
});

test("主智能体首次给出无效计划时会自动重试一次", async () => {
  let planCalls = 0;
  const brain = {
    name: "clumsy-lead",
    async plan() {
      planCalls++;
      if (planCalls === 1) {
        return {
          steps: [
            { id: "a", title: "A", role: "researcher", prompt: "a", dependsOn: ["b"] },
            { id: "b", title: "B", role: "researcher", prompt: "b", dependsOn: ["a"] },
          ],
        };
      }
      return { steps: [{ id: "s1", title: "OK", role: "researcher", prompt: "x", dependsOn: [] }] };
    },
    async act() {
      return { type: "final", text: "fine", summary: "fine" };
    },
    async synthesize() {
      return { report: "recovered" };
    },
  };
  const orch = new Orchestrator({ brain, workspace: WORKSPACE, limits: { retriesPerTurn: 1 } });
  const run = await orch.run("计划重试");
  assert.equal(planCalls, 2);
  assert.equal(run.agents.length, 1);
  assert.equal(run.trace.filter((e) => e.type === "plan.invalid").length, 1);
});

test("计划始终无效时抛出 PlanError", async () => {
  const brain = {
    name: "bad-lead",
    async plan() {
      return { steps: [{ id: "x", title: "X", role: "nobody", prompt: "x" }] };
    },
    async act() {
      throw new Error("should not be called");
    },
    async synthesize() {
      throw new Error("should not be called");
    },
  };
  const orch = new Orchestrator({ brain, workspace: WORKSPACE, limits: { retriesPerTurn: 1 } });
  await assert.rejects(() => orch.run("坏计划"), PlanError);
});

test("汇总失败时回退到子智能体的原始结论", async () => {
  const brain = {
    name: "silent-lead",
    async plan() {
      return { steps: [{ id: "s1", title: "步骤", role: "researcher", prompt: "x", dependsOn: [] }] };
    },
    async act() {
      return { type: "final", text: "子智能体原始结论", summary: "原始摘要" };
    },
    async synthesize() {
      throw new Error("汇总接口挂了");
    },
  };
  const orch = new Orchestrator({ brain, workspace: WORKSPACE, limits: { retriesPerTurn: 0 } });
  const run = await orch.run("汇总失败测试");
  assert.match(run.report, /汇总阶段失败/);
  assert.match(run.report, /子智能体原始结论/);
  assert.match(run.report, /汇总接口挂了/);
});
