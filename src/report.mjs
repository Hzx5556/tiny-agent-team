import { escapeHtml, inline, mdToHtml } from "./markdown.mjs";

function statusOf(agent) {
  if (agent.skipped) return { icon: "⏭️", label: "已跳过", cls: "muted" };
  if (!agent.ok) return { icon: "❌", label: "失败", cls: "bad" };
  if (agent.incomplete) return { icon: "⚠️", label: "未完成（预算）", cls: "warn" };
  return { icon: "✅", label: "完成", cls: "good" };
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(2)} s`;
}

/** Markdown report: lead agent's synthesis + deterministic run statistics appendix. */
export function renderMarkdown(run) {
  const lines = [run.report.trim(), "", "---", "", "## 运行统计", ""];
  lines.push(`- 运行模式：${run.brain}`);
  lines.push(`- 运行 ID：\`${run.runId}\``);
  lines.push(`- 总用时：${seconds(run.durationMs)}`);
  lines.push(
    `- Token：输入 ${run.budget.inputTokens} / 输出 ${run.budget.outputTokens} / 合计 ${run.budget.totalTokens}` +
      (run.budget.toolBudgetHit ? "（工具调用触发过预算上限）" : ""),
  );
  lines.push(`- 工具调用：${run.budget.toolCalls} / 上限 ${run.limits.maxToolCalls}`);
  lines.push("");
  lines.push("| 子智能体 | 角色 | 依赖 | 状态 | 工具调用 | 用时 |");
  lines.push("| --- | --- | --- | --- | ---: | ---: |");
  for (const a of run.agents) {
    const st = statusOf(a);
    const status = a.ok ? st.icon + " " + st.label : `${st.icon} ${st.label}${a.error ? `：${a.error}` : ""}`;
    lines.push(
      `| ${a.id} · ${a.title} | ${a.roleTitle} | ${a.dependsOn.length ? a.dependsOn.join(", ") : "—"} | ${status.replace(/\|/g, "\\|")} | ${a.toolCalls} | ${a.durationMs} ms |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function renderHtml(run) {
  const agents = run.agents
    .map((agent) => {
      const st = statusOf(agent);
      const tools = agent.transcript.length
        ? `<details class="tools"><summary>工具调用记录（${agent.transcript.length}）</summary><ol>${agent.transcript
            .map((t) => {
              const argText = JSON.stringify(t.args ?? {});
              const body = t.ok
                ? `<pre>${escapeHtml(t.output)}</pre>`
                : `<p class="err">${escapeHtml(t.error ?? "失败")}</p>`;
              return `<li><code class="call">${escapeHtml(t.tool)}</code> <span class="args">${escapeHtml(argText)}</span>${body}</li>`;
            })
            .join("")}</ol></details>`
        : `<p class="no-tools">没有工具调用记录</p>`;
      const body = agent.ok
        ? `${agent.text ? `<div class="agent-text">${mdToHtml(agent.text)}</div>` : ""}${tools}`
        : `<p class="err">${escapeHtml(agent.error ?? "未完成")}</p>${tools}`;
      return `
        <article class="agent" style="--role:${escapeHtml(agent.color)}">
          <header>
            <span class="avatar" aria-hidden="true">${escapeHtml(agent.icon)}</span>
            <div class="who">
              <h3>${escapeHtml(agent.title)} <span class="id">${escapeHtml(agent.id)}</span></h3>
              <p class="role">${escapeHtml(agent.roleTitle)} · <code>${escapeHtml(agent.role)}</code></p>
            </div>
            <span class="pill ${st.cls}">${st.icon} ${escapeHtml(st.label)}</span>
          </header>
          <p class="summary">${escapeHtml(agent.summary || (agent.ok ? "" : "无摘要"))}</p>
          <div class="meta">
            <span>依赖：${agent.dependsOn.length ? agent.dependsOn.map((d) => `<code>${escapeHtml(d)}</code>`).join(" ") : "无（可并行）"}</span>
            <span>工具调用：${agent.toolCalls}</span>
            <span>用时：${agent.durationMs} ms</span>
          </div>
          ${body}
        </article>`;
    })
    .join("\n");

  const okCount = run.agents.filter((a) => a.ok).length;
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>运行报告 · ${escapeHtml(run.goal)}</title>
<style>
  :root {
    --bg: #f4f6fb; --card: #ffffff; --text: #1b2333; --muted: #5d6b82; --line: #e3e8f2;
    --accent: #4f46e5; --good-bg: #e7f8ef; --good-fg: #11724a; --bad-bg: #fdecec; --bad-fg: #b42318;
    --warn-bg: #fff4e0; --warn-fg: #9a5b00; --muted-bg: #eef1f6; --code-bg: #f1f4fa;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1420; --card: #171e2e; --text: #e7ecf6; --muted: #9aa8bf; --line: #2a3549;
      --accent: #8b8cf8; --good-bg: #123326; --good-fg: #6ee7b7; --bad-bg: #3a1a1a; --bad-fg: #fca5a5;
      --warn-bg: #3a2a10; --warn-fg: #fcd34d; --muted-bg: #222c3e; --code-bg: #111827;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text);
    font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif; line-height: 1.65; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 32px 20px 56px; }
  .hero { background: linear-gradient(135deg, #4f46e5, #0ea5e9); color: #fff; border-radius: 18px; padding: 26px 28px; }
  .hero .kicker { font-size: 12px; letter-spacing: .14em; text-transform: uppercase; opacity: .85; margin: 0 0 6px; }
  .hero h1 { margin: 0 0 10px; font-size: 24px; line-height: 1.35; }
  .hero .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  .chip { background: rgba(255,255,255,.16); border: 1px solid rgba(255,255,255,.25); border-radius: 999px; padding: 3px 11px; font-size: 12px; }
  .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 18px 0 26px; }
  .stat { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px; }
  .stat b { display: block; font-size: 22px; font-variant-numeric: tabular-nums; }
  .stat span { font-size: 12px; color: var(--muted); }
  h2.sec { font-size: 16px; margin: 28px 0 12px; color: var(--muted); font-weight: 600; letter-spacing: .04em; }
  .agent { background: var(--card); border: 1px solid var(--line); border-left: 4px solid var(--role, var(--accent));
    border-radius: 14px; padding: 16px 18px; margin-bottom: 12px; }
  .agent header { display: flex; align-items: center; gap: 12px; }
  .avatar { width: 38px; height: 38px; border-radius: 10px; background: var(--role, var(--accent)); color: #fff;
    display: grid; place-items: center; font-size: 18px; flex: none; }
  .who { flex: 1; min-width: 0; }
  .who h3 { margin: 0; font-size: 15px; }
  .who .id { font-size: 12px; color: var(--muted); font-weight: 500; margin-left: 4px; }
  .who .role { margin: 2px 0 0; font-size: 12px; color: var(--muted); }
  .pill { font-size: 12px; border-radius: 999px; padding: 3px 10px; white-space: nowrap; }
  .pill.good { background: var(--good-bg); color: var(--good-fg); }
  .pill.bad { background: var(--bad-bg); color: var(--bad-fg); }
  .pill.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .pill.muted { background: var(--muted-bg); color: var(--muted); }
  .summary { margin: 10px 0 6px; font-weight: 600; }
  .meta { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; color: var(--muted); margin-bottom: 8px; }
  .agent-text :first-child { margin-top: 8px; }
  .agent-text h3, .report h2, .report h3 { font-size: 15px; margin: 16px 0 6px; }
  .agent-text ul, .report ul, .report ol { padding-left: 22px; margin: 6px 0 10px; }
  .agent-text li, .report li { margin: 4px 0; }
  code { background: var(--code-bg); border-radius: 5px; padding: 1px 5px; font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: .9em; }
  pre { background: var(--code-bg); border-radius: 10px; padding: 10px 12px; overflow: auto; font-size: 12px; line-height: 1.5; }
  details.tools { margin-top: 8px; border-top: 1px dashed var(--line); padding-top: 8px; }
  details.tools summary { cursor: pointer; color: var(--muted); font-size: 13px; }
  details.tools ol { padding-left: 20px; }
  details.tools li { margin: 8px 0; }
  .call { font-weight: 600; }
  .args { color: var(--muted); font-family: ui-monospace, Consolas, monospace; font-size: 12px; word-break: break-all; }
  .err { color: var(--bad-fg); font-size: 13px; }
  .no-tools { color: var(--muted); font-size: 12px; margin: 6px 0 0; }
  .report { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 22px 26px; }
  .report h1 { font-size: 20px; margin: 0 0 10px; }
  .report h2 { font-size: 16px; margin-top: 22px; }
  .report blockquote { margin: 8px 0 14px; padding: 8px 14px; border-left: 3px solid var(--accent); background: var(--code-bg); border-radius: 0 8px 8px 0; color: var(--muted); }
  .report table { border-collapse: collapse; width: 100%; font-size: 13px; margin: 10px 0; }
  .report th, .report td { border: 1px solid var(--line); padding: 6px 9px; text-align: left; }
  footer { margin-top: 26px; text-align: center; color: var(--muted); font-size: 12px; }
  @media (max-width: 640px) { .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
</head>
<body>
<div class="wrap">
  <section class="hero">
    <p class="kicker">Tiny Agent Team · Run Report</p>
    <h1>${escapeHtml(run.goal)}</h1>
    <div class="chips">
      <span class="chip">运行模式：${escapeHtml(run.brain)}</span>
      <span class="chip">运行 ID：${escapeHtml(run.runId)}</span>
      <span class="chip">${escapeHtml(run.startedAt)}</span>
    </div>
  </section>

  <section class="stats">
    <div class="stat"><b>${okCount}/${run.agents.length}</b><span>子任务完成</span></div>
    <div class="stat"><b>${run.budget.toolCalls}</b><span>工具调用（上限 ${run.limits.maxToolCalls}）</span></div>
    <div class="stat"><b>${run.budget.totalTokens}</b><span>Token（输入 ${run.budget.inputTokens} / 输出 ${run.budget.outputTokens}）</span></div>
    <div class="stat"><b>${seconds(run.durationMs)}</b><span>总用时</span></div>
  </section>

  <h2 class="sec">子智能体 delegation tree</h2>
  ${agents}

  <h2 class="sec">主智能体最终报告</h2>
  <section class="report">${mdToHtml(run.report)}</section>

  <footer>由 tiny-agent-team 生成 · 零依赖 Node.js · <code>runs/&lt;id&gt;/trace.json</code> 保存完整事件轨迹</footer>
</div>
</body>
</html>
`;
  return html;
}

export { inline };
