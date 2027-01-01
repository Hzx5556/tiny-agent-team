import { createToolbox } from "./tools.mjs";
import { ROLES } from "./team.mjs";
import { PlanError, nowIso, oneLine, timestampSlug, withTimeout } from "./util.mjs";

function errorMessage(err) {
  return err?.message ?? String(err);
}

/** Validate and normalize a lead-agent plan. Throws PlanError on any problem. */
export function validatePlan(steps, roles = ROLES, limits = {}) {
  const maxSteps = limits.maxSteps ?? 8;
  if (!Array.isArray(steps) || steps.length === 0) throw new PlanError("计划必须包含至少一个子任务（steps 数组）");
  if (steps.length > maxSteps) throw new PlanError(`子任务数量 ${steps.length} 超过上限 maxSteps=${maxSteps}`);

  const normalized = [];
  const ids = new Set();
  for (const raw of steps) {
    if (!raw || typeof raw !== "object") throw new PlanError("子任务必须是对象");
    const id = String(raw.id ?? "").trim();
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new PlanError(`子任务 id 非法：${JSON.stringify(raw.id)}`);
    if (ids.has(id)) throw new PlanError(`子任务 id 重复：${id}`);
    const role = String(raw.role ?? "").trim();
    if (!roles[role]) throw new PlanError(`子任务 ${id} 使用了未知角色：${JSON.stringify(raw.role)}`);
    const prompt = String(raw.prompt ?? "").trim();
    if (!prompt) throw new PlanError(`子任务 ${id} 缺少 prompt`);
    const dependsOn = raw.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.some((d) => typeof d !== "string")) {
      throw new PlanError(`子任务 ${id} 的 dependsOn 必须是字符串数组`);
    }
    ids.add(id);
    normalized.push({
      id,
      title: String(raw.title ?? "").trim() || id,
      role,
      prompt,
      dependsOn: [...new Set(dependsOn)],
    });
  }

  for (const step of normalized) {
    for (const dep of step.dependsOn) {
      if (dep === step.id) throw new PlanError(`子任务 ${step.id} 不能依赖自己`);
      if (!ids.has(dep)) throw new PlanError(`子任务 ${step.id} 依赖了不存在的 ${dep}`);
    }
  }

  // Cycle check (Kahn): if some nodes never reach in-degree zero, there is a cycle.
  const indegree = new Map(normalized.map((s) => [s.id, s.dependsOn.length]));
  const queue = normalized.filter((s) => s.dependsOn.length === 0).map((s) => s.id);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift();
    visited++;
    for (const step of normalized) {
      if (step.dependsOn.includes(id)) {
        indegree.set(step.id, indegree.get(step.id) - 1);
        if (indegree.get(step.id) === 0) queue.push(step.id);
      }
    }
  }
  if (visited !== normalized.length) throw new PlanError("子任务依赖存在环（例如 a 依赖 b、b 又依赖 a）");

  return normalized;
}

/**
 * Execute a validated DAG. Independent steps run in parallel up to `concurrency`;
 * a failed step causes its dependents to be skipped (not executed).
 * `results` always contains an entry for every step.
 */
export async function executeDag(steps, worker, { concurrency = 2 } = {}) {
  const limit = Math.max(1, Number(concurrency) || 1);
  const results = new Map();
  const started = new Set();
  const skipped = new Set();
  const failed = new Set();
  const active = new Map();
  const order = [];

  const markSkipped = (step, cause) => {
    skipped.add(step.id);
    results.set(step.id, {
      id: step.id,
      ok: false,
      skipped: true,
      error: `前置步骤未成功，已跳过（${cause}）`,
      transcript: [],
      toolCalls: 0,
      durationMs: 0,
    });
  };

  while (true) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const step of steps) {
        if (started.has(step.id) || skipped.has(step.id)) continue;
        const badDep = step.dependsOn.find((dep) => failed.has(dep) || skipped.has(dep));
        if (badDep) {
          markSkipped(step, badDep);
          changed = true;
        }
      }
    }

    for (const step of steps) {
      if (active.size >= limit) break;
      if (started.has(step.id) || skipped.has(step.id)) continue;
      if (!step.dependsOn.every((dep) => results.has(dep) && results.get(dep).ok)) continue;
      started.add(step.id);
      order.push(step.id);
      const upstream = step.dependsOn.map((dep) => results.get(dep));
      const task = Promise.resolve()
        .then(() => worker(step, upstream))
        .then(
          (raw) => {
            const ok = raw && raw.ok !== false;
            const result = { id: step.id, ...raw, ok };
            results.set(step.id, result);
            if (!ok) failed.add(step.id);
            return result;
          },
          (err) => {
            const result = {
              id: step.id,
              ok: false,
              error: errorMessage(err),
              transcript: [],
              toolCalls: 0,
              durationMs: 0,
            };
            results.set(step.id, result);
            failed.add(step.id);
            return result;
          },
        )
        .finally(() => {
          active.delete(step.id);
        });
      active.set(step.id, task);
    }

    if (active.size === 0) break;
    await Promise.race(active.values());
  }

  return { results, order, skipped: [...skipped] };
}

function fallbackReport(goal, steps, results, error) {
  const lines = [
    `# 核查报告：${goal}`,
    "",
    `> 主智能体汇总阶段失败（${error}），以下为各子智能体的原始结论。`,
    "",
  ];
  for (const step of steps) {
    const r = results.get(step.id);
    lines.push(`## ${step.title}（${step.id}）`);
    lines.push("");
    lines.push(r?.ok ? r.text : `_未完成：${r?.error ?? "无结果"}_`);
    lines.push("");
  }
  return lines.join("\n");
}

export class Orchestrator {
  constructor({ brain, workspace, roles = ROLES, limits = {} } = {}) {
    if (!brain) throw new Error("Orchestrator 需要 brain");
    if (!workspace) throw new Error("Orchestrator 需要 workspace");
    this.brain = brain;
    this.workspace = workspace;
    this.roles = roles;
    this.limits = {
      maxSteps: 8,
      concurrency: 2,
      maxTurnsPerAgent: 6,
      maxToolCalls: 24,
      maxTokens: 200_000,
      turnTimeoutMs: 60_000,
      retriesPerTurn: 1,
      ...limits,
    };
    this.toolbox = createToolbox(workspace, { allowedCommands: limits.allowedCommands });
  }

  addUsage(budget, usage) {
    budget.inputTokens += Math.max(0, Number(usage?.inputTokens) || 0);
    budget.outputTokens += Math.max(0, Number(usage?.outputTokens) || 0);
  }

  tokensExceeded(budget) {
    return budget.inputTokens + budget.outputTokens > this.limits.maxTokens;
  }

  async run(goal, { onEvent } = {}) {
    const cleanGoal = String(goal ?? "").trim();
    if (!cleanGoal) throw new Error("缺少任务目标（goal）");
    const startedMs = Date.now();
    const runId = timestampSlug(new Date(startedMs));
    const trace = [];
    const emit = (type, data = {}) => {
      const event = { atMs: Date.now() - startedMs, type, ...data };
      trace.push(event);
      if (typeof onEvent === "function") onEvent(event);
    };
    const budget = { inputTokens: 0, outputTokens: 0, toolCalls: 0, maxToolCalls: this.limits.maxToolCalls, toolBudgetHit: false };

    emit("run.start", { goal: cleanGoal, brain: this.brain.name ?? "unknown", limits: this.limits });

    // 1) Lead plans.
    let steps = null;
    const planAttempts = 1 + this.limits.retriesPerTurn;
    for (let attempt = 1; attempt <= planAttempts; attempt++) {
      try {
        const planned = await withTimeout(
          Promise.resolve().then(() => this.brain.plan({ goal: cleanGoal, roles: this.roles })),
          this.limits.turnTimeoutMs,
          "主智能体规划",
        );
        this.addUsage(budget, planned?.usage);
        steps = validatePlan(planned?.steps, this.roles, this.limits);
        break;
      } catch (err) {
        emit("plan.invalid", { attempt, error: errorMessage(err) });
        if (attempt === planAttempts) {
          throw new PlanError(`主智能体任务拆解无效：${errorMessage(err)}`);
        }
      }
    }
    emit("plan.created", { steps: steps.map((s) => ({ id: s.id, role: s.role, title: s.title, dependsOn: s.dependsOn })) });

    // 2) Workers execute the DAG.
    const { results, order } = await executeDag(
      steps,
      async (step, upstream) => {
        emit("subagent.start", { id: step.id, role: step.role, title: step.title });
        const result = await this.runSubagent(cleanGoal, step, upstream, budget, emit);
        emit("subagent.done", {
          id: step.id,
          role: step.role,
          ok: result.ok,
          toolCalls: result.toolCalls,
          durationMs: result.durationMs,
          error: result.error,
          incomplete: result.incomplete === true,
        });
        return result;
      },
      { concurrency: this.limits.concurrency },
    );
    for (const step of steps) {
      const r = results.get(step.id);
      if (r?.skipped) emit("subagent.skipped", { id: step.id, role: step.role, error: r.error });
    }

    // 3) Lead synthesizes the final report.
    let report = null;
    try {
      if (this.tokensExceeded(budget)) throw new Error(`token 预算已用尽（${budget.inputTokens + budget.outputTokens} / ${this.limits.maxTokens}）`);
      const synthesized = await withTimeout(
        Promise.resolve().then(() => this.brain.synthesize({ goal: cleanGoal, steps, results })),
        this.limits.turnTimeoutMs,
        "主智能体汇总",
      );
      this.addUsage(budget, synthesized?.usage);
      report = String(synthesized?.report ?? "").trim() || null;
      if (!report) throw new Error("汇总结果为空");
    } catch (err) {
      emit("synthesis.failed", { error: errorMessage(err) });
      report = fallbackReport(cleanGoal, steps, results, errorMessage(err));
    }

    const agents = steps.map((step) => {
      const r = results.get(step.id);
      const role = this.roles[step.role];
      return {
        id: step.id,
        title: step.title,
        role: step.role,
        roleTitle: role.title,
        icon: role.icon,
        color: role.color,
        prompt: step.prompt,
        dependsOn: step.dependsOn,
        ok: Boolean(r?.ok),
        skipped: Boolean(r?.skipped),
        incomplete: Boolean(r?.incomplete),
        error: r?.error ?? null,
        summary: r?.summary ?? "",
        text: r?.text ?? "",
        transcript: r?.transcript ?? [],
        toolCalls: r?.toolCalls ?? 0,
        durationMs: r?.durationMs ?? 0,
      };
    });

    const finishedMs = Date.now();
    const run = {
      runId,
      goal: cleanGoal,
      brain: this.brain.name ?? "unknown",
      workspace: this.toolbox.root,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: finishedMs - startedMs,
      steps,
      agents,
      order,
      results,
      report,
      budget: { ...budget, totalTokens: budget.inputTokens + budget.outputTokens },
      limits: this.limits,
      trace,
    };
    emit("run.done", { durationMs: run.durationMs, ok: agents.some((a) => a.ok), toolCalls: budget.toolCalls });
    return run;
  }

  async runSubagent(goal, step, upstream, budget, emit) {
    const role = this.roles[step.role];
    const allowedTools = new Set(role.tools);
    const transcript = [];
    const startedMs = Date.now();
    let executedTools = 0;
    let turns = 0;

    const finish = (extra) => ({
      id: step.id,
      toolCalls: executedTools,
      transcript,
      durationMs: Date.now() - startedMs,
      turns,
      usage: { inputTokens: 0, outputTokens: 0 },
      ...extra,
    });

    for (let turn = 0; turn < this.limits.maxTurnsPerAgent; turn++) {
      turns = turn + 1;
      if (this.tokensExceeded(budget)) {
        return finish({ ok: false, error: `token 预算已用尽（上限 ${this.limits.maxTokens}）` });
      }

      let decision;
      for (let attempt = 0; ; attempt++) {
        try {
          decision = await withTimeout(
            Promise.resolve().then(() =>
              this.brain.act({ goal, role, step, upstream, transcript, turn: turn + 1, allowedTools: [...allowedTools] }),
            ),
            this.limits.turnTimeoutMs,
            `子智能体 ${step.id} 第 ${turn + 1} 轮推理`,
          );
          this.addUsage(budget, decision?.usage);
          break;
        } catch (err) {
          emit("subagent.retry", { id: step.id, turn: turn + 1, attempt: attempt + 1, error: errorMessage(err) });
          if (attempt >= this.limits.retriesPerTurn) {
            return finish({ ok: false, error: `推理失败：${errorMessage(err)}` });
          }
        }
      }

      if (!decision || typeof decision !== "object") {
        return finish({ ok: false, error: "子智能体没有返回有效决策对象" });
      }

      if (decision.type === "final") {
        const text = String(decision.text ?? "").trim();
        const summary = String(decision.summary ?? "").trim() || oneLine(text, 80);
        return finish({ ok: true, text, summary });
      }

      if (decision.type === "tool") {
        const toolName = String(decision.tool ?? "");
        const args = decision.args && typeof decision.args === "object" ? decision.args : {};
        if (!allowedTools.has(toolName)) {
          transcript.push({ tool: toolName, args, ok: false, error: `角色 ${role.id} 无权使用工具 ${toolName}（允许：${[...allowedTools].join(", ")}）` });
          emit("tool.denied", { id: step.id, tool: toolName });
          continue;
        }
        if (budget.toolCalls >= budget.maxToolCalls) {
          budget.toolBudgetHit = true;
          transcript.push({ tool: toolName, args, ok: false, error: `工具调用预算已用尽（上限 ${budget.maxToolCalls} 次），请基于已有观察直接给出结论` });
          emit("budget.exhausted", { id: step.id, kind: "toolCalls", limit: budget.maxToolCalls });
          continue;
        }
        budget.toolCalls++;
        executedTools++;
        try {
          const output = await this.toolbox.call(toolName, args);
          transcript.push({ tool: toolName, args, ok: true, output });
          emit("tool.call", { id: step.id, tool: toolName, args, ok: true, chars: output.length });
        } catch (err) {
          transcript.push({ tool: toolName, args, ok: false, error: errorMessage(err) });
          emit("tool.call", { id: step.id, tool: toolName, args, ok: false, error: errorMessage(err) });
        }
        continue;
      }

      return finish({ ok: false, error: `不支持的决策类型：${JSON.stringify(decision.type)}` });
    }

    const observations = transcript.filter((e) => e.ok).length;
    if (budget.toolBudgetHit) {
      return finish({
        ok: true,
        incomplete: true,
        summary: "工具调用预算耗尽，提前结束",
        text: `工具调用预算耗尽（上限 ${budget.maxToolCalls} 次），子智能体未能在轮次内给出最终结论；已收集 ${observations} 条工具观察，详见 trace。`,
      });
    }
    return finish({ ok: false, error: `子智能体在 ${this.limits.maxTurnsPerAgent} 轮内没有给出最终结论` });
  }
}

export function createRunSummary(run) {
  const ok = run.agents.filter((a) => a.ok && !a.incomplete).length;
  return `${ok}/${run.agents.length} 个子任务完成，工具调用 ${run.budget.toolCalls} 次，用时 ${run.durationMs} ms（${nowIso()} 记录）`;
}
