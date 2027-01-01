import { ROLES, getRole } from "../team.mjs";
import { estimateTokens } from "../util.mjs";

/**
 * Offline brain used by the demo and the tests. It plays both the lead agent
 * and all worker roles, following scripted tool calls but computing findings
 * from the *actual* tool output, so the demo is not a canned transcript.
 */

const SCRIPTS = {
  researcher: [
    { tool: "list_dir", args: { path: "." } },
    { tool: "read_file", args: { path: "README.md" } },
    { tool: "read_file", args: { path: "main/app_main.c" } },
  ],
  code_auditor: [
    { tool: "read_file", args: { path: "main/app_main.c" } },
    { tool: "read_file", args: { path: "main/sensor.c" } },
    { tool: "search", args: { pattern: "TODO" } },
  ],
  doc_reviewer: [
    { tool: "read_file", args: { path: "README.md" } },
    { tool: "read_file", args: { path: "main/app_main.c" } },
    { tool: "read_file", args: { path: "main/sensor.c" } },
  ],
  test_planner: [
    { tool: "read_file", args: { path: "README.md" } },
    { tool: "list_dir", args: { path: "." } },
  ],
};

function okOutputs(transcript, pathPattern) {
  return transcript
    .filter((e) => e.tool && e.ok && (!pathPattern || pathPattern.test(e.args?.path ?? "")))
    .map((e) => e.output)
    .join("\n");
}

function researcherReport(transcript) {
  const files = transcript.filter((e) => e.tool === "read_file" && e.ok).map((e) => e.args.path);
  const text = okOutputs(transcript);
  const lines = [
    "#### 项目概览",
    `- 已读取文件：${files.length ? files.map((f) => `\`${f}\``).join("、") : "（无）"}。`,
  ];
  if (/ESP32/.test(text) && /MQTT/.test(text)) {
    lines.push("- 项目类型：ESP32 温湿度采集节点，通过 MQTT 上报温度数据。");
  }
  if (/app_main\s*\(/.test(text) && /read_temperature\s*\(/.test(text)) {
    lines.push("- 启动流程：`app_main()` 初始化 Wi-Fi 与 MQTT，然后在 `while (1)` 里调用 `read_temperature()` 并发布消息。");
  }
  if (/sensor\.c/.test(text) || /SHT30/.test(text)) {
    lines.push("- 传感层：`main/sensor.c` 负责 SHT30 读取与换算，失败时返回错误码。");
  }
  lines.push("- 入口文件：`main/app_main.c`；传感器：`main/sensor.c`、`main/sensor.h`。");
  return lines.join("\n");
}

function codeAuditFindings(transcript) {
  const text = okOutputs(transcript);
  const findings = [];
  if (/vTaskDelay\s*\(/.test(text)) {
    findings.push(
      "**阻塞延时**：`main/app_main.c` 的主循环用 `vTaskDelay(SAMPLE_INTERVAL_MS / portTICK_PERIOD_MS)` 阻塞约 2 秒，期间无法处理 MQTT 事件或其它任务。建议改成 `esp_timer` 周期回调，或独立采样任务 + 队列。",
    );
  }
  if (/-999\.0f/.test(text) && /read_temperature\s*\(\)/.test(text) && !/if\s*\(\s*temp\s*<\s*0\s*\)/.test(text)) {
    findings.push(
      "**错误码未检查**：`main/sensor.c` 的 `read_temperature()` 失败时返回 `-999.0f`，而 `main/app_main.c` 直接把 `temp` 格式化进 JSON 上报，没有过滤非法读数。",
    );
  }
  if (/TODO:\s*add CRC check/i.test(text)) {
    findings.push(
      "**缺少 CRC 校验**：`main/sensor.c` 里 `// TODO: add CRC check for SHT30 data` 尚未实现，I2C 受干扰时可能把坏字节当成正常温度。",
    );
  }
  if (/sprintf|snprintf\(payload/.test(text)) {
    findings.push("- 已确认负载使用 `snprintf(payload, sizeof(payload), ...)` 拼接，未发现明显缓冲区溢出。");
  }
  if (!findings.length) {
    findings.push("未从已读取的代码中发现预设风险点（输入文件可能不是示例固件）。");
  }
  return ["#### 代码审计发现", ...findings.map((f) => (f.startsWith("-") ? f : `- ${f}`))].join("\n");
}

function docReviewReport(transcript) {
  const readme = okOutputs(transcript, /readme/i);
  const code = okOutputs(transcript, /\.(c|h)$|app_main|sensor/i);
  const mismatches = [];
  if (/sensors\/\{device_id\}\/telemetry/.test(readme) && /home\/%s\/temp/.test(code)) {
    mismatches.push(
      "- **MQTT 主题不一致**：README 写的是 `sensors/{device_id}/telemetry`，`main/app_main.c` 实际发布到 `home/%s/temp`（`MQTT_TOPIC_FMT`）。",
    );
  }
  if (/5\s*秒/.test(readme) && /SAMPLE_INTERVAL_MS\s+2000/.test(code)) {
    mismatches.push("- **采样周期不一致**：README 声称每 5 秒采样，代码里 `SAMPLE_INTERVAL_MS` 是 `2000`（2 秒）。");
  }
  if (/缓存/.test(readme) && /100\s*条/.test(readme) && !/cache|nvs|spiffs|ringbuf|queue/i.test(code)) {
    mismatches.push("- **离线缓存缺失**：README 声称断网时缓存最近 100 条读数，但 `app_main.c` 里没有任何缓存或补发逻辑。");
  }
  if (/(LWT|遗嘱)/i.test(readme) && !/lwt|will/i.test(code)) {
    mismatches.push("- **MQTT 遗嘱未配置**：README 描述了掉线时向 `sensors/{device_id}/status` 发布 `offline`，但 `esp_mqtt_client_config_t` 里没有设置遗嘱（last will）。");
  }
  const body = mismatches.length
    ? mismatches
    : ["- 在已检查的条目上，README 与代码一致（或输入文件不是示例固件）。"];
  return ["#### 文档与代码差异", ...body].join("\n");
}

function testPlanReport(transcript, upstream) {
  const from = upstream.length ? `（参考了 ${upstream.length} 份前置结论）` : "";
  return [
    `#### 最小验证清单${from}`,
    "1. **构建冒烟**：执行 `idf.py build`；通过标准：编译无 error、无新增 warning。",
    "2. **阻塞延时回归**：采样等待期间给设备发一条 MQTT 下行消息；通过标准：1 秒内收到回调（当前实现需等满 2 秒）。",
    "3. **传感器错误路径**：拔掉 SHT30 后上电；通过标准：不上报 `-999` 或 `-1` 的读数，并打印错误日志。",
    "4. **主题与周期对齐**：抓取 MQTT 报文；通过标准：主题为 `sensors/node-01/telemetry`、周期 5 秒，或把 README 改成与实现一致。",
    "5. **断网缓存补发**：断网 2 分钟后恢复；通过标准：缓存读数按顺序补发且不重复。",
  ].join("\n");
}

function workerFinal(roleId, transcript, upstream) {
  switch (roleId) {
    case "researcher":
      return { text: researcherReport(transcript), summary: "梳理了示例固件的目录结构、启动流程与传感层" };
    case "code_auditor":
      return { text: codeAuditFindings(transcript), summary: "发现阻塞延时、未检查的 -999 错误码与缺失的 CRC 校验" };
    case "doc_reviewer":
      return { text: docReviewReport(transcript), summary: "README 与代码在 MQTT 主题、采样周期、离线缓存与遗嘱上不一致" };
    case "test_planner":
      return { text: testPlanReport(transcript, upstream), summary: "给出 5 项最小验证清单，覆盖高风险点" };
    default:
      return { text: "（没有为这个角色准备脚本化行为）", summary: "无结论" };
  }
}

export function createMockBrain() {
  function usage(input, output) {
    return { inputTokens: estimateTokens(input), outputTokens: estimateTokens(output) };
  }

  return {
    name: "mock（离线脚本，无需 API Key）",

    async plan({ goal }) {
      const steps = [
        {
          id: "s1",
          title: "摸清项目结构",
          role: "researcher",
          prompt: "浏览工作区目录，读取 README 与入口代码，说明项目做什么、有哪些关键文件。",
          dependsOn: [],
        },
        {
          id: "s2",
          title: "审计固件代码风险",
          role: "code_auditor",
          prompt: "阅读 main/app_main.c 与 main/sensor.c，找出阻塞、错误码、校验等可靠性风险，并标注依据。",
          dependsOn: [],
        },
        {
          id: "s3",
          title: "核对文档与代码",
          role: "doc_reviewer",
          prompt: "对照 README 的承诺与代码实现，列出不一致之处（主题、周期、缓存、遗嘱等）。",
          dependsOn: ["s1"],
        },
        {
          id: "s4",
          title: "给出验证清单",
          role: "test_planner",
          prompt: "结合前面的审计与核对结论，写出最小可执行验证清单。",
          dependsOn: ["s2", "s3"],
        },
      ];
      return { steps, usage: usage(goal, JSON.stringify(steps)) };
    },

    async act({ goal, role, step, upstream, transcript }) {
      const script = SCRIPTS[role.id] ?? [];
      const usedTools = transcript.filter((e) => e.tool).length;
      if (usedTools < script.length) {
        const next = script[usedTools];
        return {
          type: "tool",
          tool: next.tool,
          args: next.args,
          reason: "脚本化演示步骤",
          usage: usage(step.prompt, JSON.stringify(next)),
        };
      }
      const { text, summary } = workerFinal(role.id, transcript, upstream);
      return {
        type: "final",
        text,
        summary,
        usage: usage(`${goal} ${step.prompt} ${okOutputs(transcript).slice(0, 2000)}`, text),
      };
    },

    async synthesize({ goal, steps, results }) {
      const icon = (roleId) => ROLES[roleId]?.icon ?? "•";
      const title = (roleId) => ROLES[roleId]?.title ?? roleId;
      const done = steps.filter((s) => results.get(s.id)?.ok);
      const lines = [
        `# 核查报告：${goal}`,
        "",
        `> 主智能体拆解出 ${steps.length} 个子任务，${done.length} 个成功完成；以下结论全部来自子智能体的一手工具观察。`,
        "",
        "## 一、结论摘要",
        "",
        ...steps.map((s) => {
          const r = results.get(s.id);
          return `- **${title(s.role)}（${s.id}）**：${r?.ok ? r.summary : `未完成（${r?.error ?? "已跳过"}）`}`;
        }),
        "",
        "## 二、各子智能体发现",
        "",
      ];
      for (const s of steps) {
        const r = results.get(s.id);
        lines.push(`### ${icon(s.role)} ${title(s.role)} · ${s.title}`);
        lines.push("");
        lines.push(r?.ok ? r.text : `_未完成：${r?.error ?? "依赖的前置任务失败或已跳过。"}_`);
        if (r?.ok) {
          const bad = r.transcript.filter((e) => !e.ok).length;
          lines.push("");
          lines.push(`_工具调用 ${r.transcript.length} 次${bad ? `（其中 ${bad} 次失败）` : ""} · 用时 ${r.durationMs} ms_`);
        }
        lines.push("");
      }
      lines.push("## 三、建议的下一步");
      lines.push("");
      lines.push("1. 先修 **阻塞延时** 与 **错误码未检查**：前者影响 MQTT 响应，后者会把 `-999` 当温度发出去。");
      lines.push("2. 统一 MQTT 主题与采样周期，二选一：改代码对齐 README，或更新 README 并在发布说明里写清楚。");
      lines.push("3. 补齐 SHT30 CRC 校验与断网缓存，或把 README 中对应承诺标记为未实现。");
      lines.push("4. 按上面的验证清单逐项回归后再烧录到真机。");
      const report = lines.join("\n");
      return { report, usage: usage(`${goal} ${done.map((s) => s.summary).join(" ")}`, report) };
    },
  };
}
