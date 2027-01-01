#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockBrain } from "./brains/mock.mjs";
import { createOpenAIBrain } from "./brains/openai.mjs";
import { Orchestrator } from "./orchestrator.mjs";
import { renderHtml, renderMarkdown } from "./report.mjs";
import { ROLES } from "./team.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, "..");
const SAMPLE_WORKSPACE = resolve(PROJECT_ROOT, "examples/esp32-sensor-demo");
const DEMO_TASK = "核查 ESP32 温湿度采集固件的可靠性风险、文档一致性和验证计划";

const HELP = `tiny-agent-team —— 一个主 Agent 指挥多个子 Agent 的最小实现

用法：
  node src/cli.mjs demo [--out <目录>]
      离线运行内置示例（ESP32 固件核查），不需要任何 API Key
  node src/cli.mjs run --task "<目标>" [选项]
      用指定目标运行一次编排
  node src/cli.mjs roles
      列出内置的子智能体角色

选项：
  --workspace <目录>        工作区（子智能体只能读写这里），默认当前目录
  --mode mock|openai|auto   mock=离线脚本；openai=任意 OpenAI 兼容接口；auto=有 AGENT_TEAM_API_KEY 就用 openai
  --base-url <url>          openai 模式的接口地址（或环境变量 AGENT_TEAM_BASE_URL）
  --model <name>            openai 模式的模型名（或环境变量 AGENT_TEAM_MODEL）
  --out <目录>              报告输出目录，默认 runs/<时间戳>
  --concurrency <n>         同时运行的子智能体数量上限，默认 2
  --max-steps <n>           计划允许的最多子任务数，默认 8
  --max-tool-calls <n>      全队共享的工具调用预算，默认 24
  --max-turns <n>           单个子智能体的最大推理轮数，默认 6
  --max-tokens <n>          Token 预算，默认 200000
  --timeout <ms>            单轮推理超时，默认 60000
  --quiet                   不打印过程日志
`;

function parseArgs(argv) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i++;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, opts };
}

function pickNumber(value, fallback) {
  if (value === undefined || value === true) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function logEvent(event) {
  switch (event.type) {
    case "plan.created":
      console.log(`🧭 主智能体拆解出 ${event.steps.length} 个子任务：`);
      for (const s of event.steps) {
        console.log(`   - ${s.id} · ${ROLES[s.role]?.title ?? s.role}：${s.title}${s.dependsOn.length ? `（依赖 ${s.dependsOn.join(", ")}）` : "（可并行）"}`);
      }
      break;
    case "plan.invalid":
      console.log(`⚠️ 计划无效（第 ${event.attempt} 次）：${event.error}`);
      break;
    case "subagent.start":
      console.log(`▶ ${event.id} · ${ROLES[event.role]?.title ?? event.role} 开始：${event.title}`);
      break;
    case "tool.call":
      if (event.ok) {
        console.log(`   🔧 ${event.id} ${event.tool} ${JSON.stringify(event.args)} → ${event.chars} 字符`);
      } else {
        console.log(`   ✗ ${event.id} ${event.tool} ${JSON.stringify(event.args)} 失败：${event.error}`);
      }
      break;
    case "tool.denied":
      console.log(`   ⛔ ${event.id} 角色无权调用工具 ${event.tool}`);
      break;
    case "budget.exhausted":
      console.log(`   ⚠️ 预算耗尽：${event.kind}（上限 ${event.limit}）`);
      break;
    case "subagent.retry":
      console.log(`   ↻ ${event.id} 第 ${event.turn} 轮重试：${event.error}`);
      break;
    case "subagent.done":
      if (event.ok) {
        console.log(`✅ ${event.id} 完成（${event.toolCalls} 次工具调用，${event.durationMs} ms${event.incomplete ? "，未完全收敛" : ""}）`);
      } else {
        console.log(`❌ ${event.id} 失败：${event.error}`);
      }
      break;
    case "subagent.skipped":
      console.log(`⏭️ ${event.id} 跳过：${event.error}`);
      break;
    case "synthesis.failed":
      console.log(`⚠️ 主智能体汇总失败，改用子智能体原始结论：${event.error}`);
      break;
    default:
      break;
  }
}

async function main() {
  const { positional, opts } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? (opts.help ? "help" : "help");

  if (command === "help" || opts.help) {
    console.log(HELP);
    return 0;
  }

  if (command === "roles") {
    for (const role of Object.values(ROLES)) {
      console.log(`${role.icon} ${role.id}（${role.title}）  工具：${role.tools.join(", ")}`);
    }
    return 0;
  }

  if (command !== "demo" && command !== "run") {
    console.error(`未知命令：${command}\n`);
    console.log(HELP);
    return 2;
  }

  const isDemo = command === "demo";
  const task = isDemo ? String(opts.task ?? DEMO_TASK) : String(opts.task ?? "").trim();
  if (!task) {
    console.error("缺少 --task \"<目标>\"（或直接运行 npm run demo 看示例）");
    return 2;
  }
  const workspace = resolve(String(opts.workspace ?? (isDemo ? SAMPLE_WORKSPACE : process.cwd())));

  const requestedMode = String(opts.mode ?? (isDemo ? "mock" : "auto")).toLowerCase();
  const mode = requestedMode === "auto" ? (process.env.AGENT_TEAM_API_KEY ? "openai" : "mock") : requestedMode;
  if (mode !== "mock" && mode !== "openai") {
    console.error(`--mode 只能是 mock、openai 或 auto（收到 ${requestedMode}）`);
    return 2;
  }

  const brain =
    mode === "mock"
      ? createMockBrain()
      : createOpenAIBrain({
          baseUrl: typeof opts["base-url"] === "string" ? opts["base-url"] : undefined,
          model: typeof opts.model === "string" ? opts.model : undefined,
        });

  const orchestrator = new Orchestrator({
    brain,
    workspace,
    limits: {
      concurrency: pickNumber(opts.concurrency, 2),
      maxSteps: pickNumber(opts["max-steps"], 8),
      maxTurnsPerAgent: pickNumber(opts["max-turns"], 6),
      maxToolCalls: pickNumber(opts["max-tool-calls"], 24),
      maxTokens: pickNumber(opts["max-tokens"], 200_000),
      turnTimeoutMs: pickNumber(opts.timeout, 60_000),
    },
  });

  if (!opts.quiet) {
    console.log(`🤖 大脑：${brain.name}`);
    console.log(`📁 工作区：${workspace}`);
    console.log(`🎯 目标：${task}\n`);
  }

  const run = await orchestrator.run(task, { onEvent: opts.quiet ? undefined : logEvent });

  const outDir = resolve(String(opts.out ?? (isDemo ? "runs/latest" : `runs/${run.runId}`)));
  mkdirSync(outDir, { recursive: true });
  const reportMd = renderMarkdown(run);
  writeFileSync(resolve(outDir, "report.md"), reportMd + "\n", "utf8");
  writeFileSync(resolve(outDir, "report.html"), renderHtml(run), "utf8");
  writeFileSync(
    resolve(outDir, "trace.json"),
    JSON.stringify(
      {
        runId: run.runId,
        goal: run.goal,
        brain: run.brain,
        workspace: run.workspace,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        durationMs: run.durationMs,
        budget: run.budget,
        limits: run.limits,
        plan: run.steps,
        events: run.trace,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  if (!opts.quiet) {
    console.log(`\n${"─".repeat(60)}\n`);
    console.log(run.report);
  }
  console.log("\n📦 产物：");
  console.log(`   ${resolve(outDir, "report.md")}`);
  console.log(`   ${resolve(outDir, "report.html")}`);
  console.log(`   ${resolve(outDir, "trace.json")}`);
  console.log(
    `\n统计：${run.agents.filter((a) => a.ok).length}/${run.agents.length} 个子任务完成 · 工具调用 ${run.budget.toolCalls} 次 · Token ${run.budget.totalTokens} · ${(run.durationMs / 1000).toFixed(2)} s`,
  );
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`\n运行失败：${err?.message ?? err}`);
    process.exitCode = 1;
  });
