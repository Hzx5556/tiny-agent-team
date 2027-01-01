import { ROLES, roleIds } from "../team.mjs";
import { estimateTokens, oneLine, truncate } from "../util.mjs";

/** Pull the first JSON object out of a model reply (tolerates ```json fences and prose). */
export function parseJsonReply(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("模型返回为空");
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    throw new Error(`模型返回的不是合法 JSON：${oneLine(cleaned, 200)}`);
  }
}

const LEAD_SYSTEM = `你是一个主智能体（Lead），负责把用户目标拆解成若干可并行或前后依赖的子任务，并分派给不同角色的子智能体。
你只能使用下列角色：
${roleIds()
  .map((id) => `- ${id}（${ROLES[id].title}）：${ROLES[id].system} 可用工具：${ROLES[id].tools.join(", ")}`)
  .join("\n")}

要求：
1. 子任务数量 2-6 个，每个都必须自包含、可独立执行，id 用 s1、s2…。
2. 没有依赖关系的子任务 dependsOn 留空数组 []，让它们并行执行；有依赖时在 dependsOn 写前置 id。
3. 不要把“汇总报告”写成子任务，那由你最后完成。
4. 只输出一个 JSON 对象，不要输出解释或 Markdown 代码块：
{"steps":[{"id":"s1","title":"简短标题","role":"researcher","prompt":"交给该子智能体的完整指令","dependsOn":[]}]}`;

function workerSystem(role) {
  return `${role.system}

工作方式：
- 你可以调用工具收集一手信息，每次只决定一个动作。
- 只能使用这些工具：${role.tools.join("、")}。工具说明：list_dir(path)、read_file(path, start?, end?)、search(pattern, path?)、write_file(path, content)、run_cmd(cmd, args, timeoutMs?)。
- 不要编造文件内容；需要事实时必须先读文件或搜索。
- 收齐足够证据后结束。

只输出一个 JSON 对象，格式二选一：
{"type":"tool","tool":"工具名","args":{...},"reason":"为什么调用它"}
{"type":"final","summary":"不超过 80 字的一句话摘要","text":"Markdown 格式的详细结论（带文件名/函数名等依据）"}`;
}

function workerUser({ goal, step, upstream, transcript }) {
  const upstreamText = upstream.length
    ? upstream
        .map((r) => `### 前置结果 ${r.id}（${ROLES[r.role]?.title ?? r.role}）\n摘要：${r.summary}\n${truncate(r.text, 1500)}`)
        .join("\n\n")
    : "（无前置结果）";
  const transcriptText = transcript.length
    ? transcript
        .map((e, i) => {
          const args = JSON.stringify(e.args ?? {});
          return e.ok
            ? `[${i + 1}] ${e.tool} ${args}\n${truncate(e.output, 2500)}`
            : `[${i + 1}] ${e.tool} ${args}\n调用失败：${e.error}`;
        })
        .join("\n\n")
    : "（尚未调用任何工具）";
  return `总目标：${goal}

你负责的子任务：${step.title}
指令：${step.prompt}

## 前置子智能体的结果
${upstreamText}

## 你已做的工具调用与观察
${transcriptText}

下一步做什么？返回工具调用或最终结论。`;
}

const SYNTH_SYSTEM = `你是一个主智能体（Lead），需要汇总各子智能体的结论，写出面向用户的最终核查报告。
要求：
- 使用简体中文 Markdown，标题层级从 # 开始。
- 结构：一、结论摘要；二、各子智能体发现（保留关键证据与文件出处，可合并重复项）；三、建议的下一步。
- 只引用子智能体观察里出现过的事实；若某子任务失败，在报告中明确说明未覆盖的部分。
- 只输出 JSON：{"report":"完整 Markdown 报告"}`;

export function createOpenAIBrain(options = {}) {
  const baseUrl = (options.baseUrl ?? process.env.AGENT_TEAM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const apiKey = options.apiKey ?? process.env.AGENT_TEAM_API_KEY ?? "";
  const model = options.model ?? process.env.AGENT_TEAM_MODEL ?? "gpt-4.1-mini";
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const retries = options.retries ?? 1;
  if (!apiKey) throw new Error("缺少 AGENT_TEAM_API_KEY；请在环境变量中提供，或用 --mode mock 运行离线演示。");

  async function chat(system, user) {
    if (typeof fetchImpl !== "function") throw new Error("当前 Node 环境没有 fetch，需要 Node 20+");
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const messages = [
        { role: "system", content: system },
        { role: "user", content: user },
      ];
      if (attempt > 0) {
        messages.push({
          role: "user",
          content: "上一次回复无法解析为要求的 JSON。请只输出一个合法 JSON 对象，不要 Markdown 代码块或额外文字。",
        });
      }
      const res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, temperature: 0, messages, response_format: { type: "json_object" } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        lastError = new Error(`LLM 请求失败（HTTP ${res.status}）：${truncate(body, 300)}`);
        if (res.status >= 500 || res.status === 429) continue;
        throw lastError;
      }
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content ?? "";
      const usage = {
        inputTokens: data.usage?.prompt_tokens ?? estimateTokens(system + user),
        outputTokens: data.usage?.completion_tokens ?? estimateTokens(content),
      };
      try {
        return { json: parseJsonReply(content), usage };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? new Error("LLM 请求失败");
  }

  return {
    name: `openai-compatible（${model} @ ${baseUrl}）`,

    async plan({ goal }) {
      const { json, usage } = await chat(LEAD_SYSTEM, `用户目标：${goal}\n\n请输出任务拆解 JSON。`);
      return { steps: json.steps, usage };
    },

    async act(context) {
      const role = context.role;
      const { json, usage } = await chat(workerSystem(role), workerUser(context));
      return { ...json, usage };
    },

    async synthesize({ goal, steps, results }) {
      const body = steps
        .map((s) => {
          const r = results.get(s.id);
          const head = `### ${s.id} · ${s.title}（${ROLES[s.role]?.title ?? s.role}）`;
          if (!r?.ok) return `${head}\n状态：未完成（${r?.error ?? "已跳过"}）`;
          return `${head}\n状态：完成\n摘要：${r.summary}\n${truncate(r.text, 4000)}`;
        })
        .join("\n\n");
      const { json, usage } = await chat(SYNTH_SYSTEM, `用户目标：${goal}\n\n子智能体结果：\n\n${body}\n\n请输出 JSON。`);
      return { report: json.report, usage };
    },
  };
}
