# tiny-agent-team

> 一个主 Agent 指挥多个子 Agent 的最小可运行实现：**零依赖、离线可演示、带预算护栏和可读报告**。

`tiny-agent-team` 演示“大 AI 指挥小 AI”的核心构件：Lead 拆解任务 → 按 DAG 分派给专长子智能体（每个只拿必要的工具和上下文）→ 并行执行、失败隔离、预算拦截 → Lead 汇总成带证据的报告。整个项目只用了 Node.js 内置模块（Node ≥ 20），**不需要安装任何依赖，也不需要 API Key 就能跑通演示**；配置环境变量后可以换成任意 OpenAI 兼容的大模型。

## 快速开始

```bash
# 1. 离线跑内置示例（ESP32 温湿度固件核查），不需要任何 Key
npm run demo

# 2. 查看内置的子智能体角色
node src/cli.mjs roles

# 3. 运行测试（Node ≥ 20）
npm test
```

`npm run demo` 会在终端打印过程日志，并生成：

```
runs/latest/
  report.md     # 主智能体汇总结论 + 运行统计附录
  report.html   # 自包含的可视化报告（无外部资源，支持深色模式）
  trace.json    # 完整事件轨迹：规划、子智能体、工具调用、预算事件
```

<img src="docs/report-preview.png" width="820" alt="report.html 报告预览：顶部统计、子智能体卡片与最终报告" />

## 它做了什么：以示例任务为例

示例工作区 [`examples/esp32-sensor-demo`](examples/esp32-sensor-demo) 是一个**故意埋了问题**的 ESP32 固件小项目。主智能体把“核查可靠性风险、文档一致性和验证计划”拆成 4 个子任务：

```mermaid
flowchart LR
  U[用户目标] --> L["主智能体 Lead<br/>规划 · 分派 · 汇总"]
  L --> S1["s1 🔎 调研员"]
  L --> S2["s2 🛡️ 代码审计员"]
  L --> S3["s3 📐 文档核对员<br/>依赖 s1"]
  L --> S4["s4 🧪 测试规划员<br/>依赖 s2、s3"]
  S1 --> L
  S2 --> L
  S3 --> L
  S4 --> L
  S1 -. 只读工具 .-> WS[(工作区)]
  S2 -. 只读工具 .-> WS
  S3 -. 只读工具 .-> WS
  S4 -. 只读工具 .-> WS
```

`s1`、`s2` 互不依赖，会**并行**启动；`s3` 等 `s1`，`s4` 等 `s2` 和 `s3`。子智能体不是背台词：它们通过工具真的去读文件、搜 `TODO`，再从读到的内容里给出结论：

- **代码审计员**：发现 `vTaskDelay` 阻塞主循环、`read_temperature()` 的 `-999.0f` 错误码没人检查、`// TODO: add CRC check` 还没做。
- **文档核对员**：README 写的是 `sensors/{device_id}/telemetry`，代码实际发到 `home/%s/temp`；README 说 5 秒一次，代码是 2000 ms；离线缓存和 MQTT 遗嘱在代码里不存在。
- **测试规划员**：基于前两者的结果产出 5 项最小验证清单。

## 接入真实大模型（可选）

默认的 `mock` 大脑是脚本化的，方便离线演示和确定性测试。把模型换成任意 OpenAI 兼容的 Chat Completions 服务只需要环境变量：

```bash
# 以 DeepSeek 为例（模型需支持 JSON 输出）
export AGENT_TEAM_API_KEY="sk-..."
export AGENT_TEAM_BASE_URL="https://api.deepseek.com/v1"
export AGENT_TEAM_MODEL="deepseek-chat"

node src/cli.mjs run \
  --task "核查 examples/esp32-sensor-demo 的可靠性风险、文档一致性和验证计划" \
  --workspace examples/esp32-sensor-demo \
  --mode openai
```

也可以直接传 `--base-url` / `--model` 参数。Lead 和子智能体都通过“只输出一个 JSON 对象”的协议交互（规划 JSON、工具调用/结束 JSON、报告 JSON）；返回非法 JSON、HTTP 429/5xx 或推理超时都会自动重试，重试仍失败则降级并如实记录。

## 设计要点

| 构件 | 做法 | 位置 |
| --- | --- | --- |
| **规划与校验** | Lead 产出 `steps`；校验 id 唯一、角色存在、依赖存在、无环、数量不超 `maxSteps`，不合法自动重试一次 | `src/orchestrator.mjs` · `validatePlan` |
| **DAG 调度** | 独立子任务按 `concurrency` 并行；依赖满足才启动；某个步骤失败或被跳过，下游级联跳过 | `src/orchestrator.mjs` · `executeDag` |
| **子智能体隔离** | 每个角色只有白名单工具（如调研员不能写文件）；上下文只包含目标、自己的子任务、上游摘要和本子智能体的观察记录 | `src/team.mjs` · `runSubagent` |
| **工具沙箱** | 所有路径解析后必须落在工作区内（拦截 `..`、工作区外绝对路径）；`run_cmd` 只允许白名单命令且不经过 shell | `src/tools.mjs` |
| **预算与恢复** | 全队共享 `maxToolCalls`；单智能体 `maxTurnsPerAgent`、`maxTokens`；单轮 `turnTimeoutMs`；失败重试 `retriesPerTurn`；工具预算耗尽可能触发优雅截断 | `src/orchestrator.mjs` |
| **可观测性** | 每次运行产出 `report.md`、自包含 `report.html` 和 `trace.json`（规划、工具调用、重试、预算事件） | `src/report.mjs` |
| **可替换大脑** | `plan / act / synthesize` 三个方法即可实现一个新的 brain；内置 `mock` 与 `openai` 两种 | `src/brains/` |

### 预算用尽时会怎样

- **工具调用预算耗尽**：后续工具请求被拒绝并在观察记录里说明原因；如果模型始终不肯收尾，子智能体被标记为 `incomplete`，报告里写出“工具调用预算耗尽，提前结束”，而不是抛异常。
- **Token 预算超限**：不再调用 Lead 的汇总阶段，直接用各子智能体的原始结论拼接一份降级报告，并在报告里标注原因。
- **单轮超时 / 推理连续失败**：该子智能体判为失败，只跳过依赖它的下游步骤，互不依赖的分支继续跑。

## 目录结构

```
tiny-agent-team/
├── src/
│   ├── cli.mjs            # 命令行入口：demo / run / roles
│   ├── orchestrator.mjs   # 计划校验、DAG 调度、预算、子智能体循环
│   ├── tools.mjs          # 工作区沙箱工具：list_dir / read_file / search / write_file / run_cmd
│   ├── team.mjs           # 角色定义与工具授权
│   ├── report.mjs         # Markdown 报告与自包含 HTML 报告
│   ├── markdown.mjs       # 极简 Markdown → HTML（全量转义，防注入）
│   ├── util.mjs           # 超时、截断、错误类型、token 估算
│   └── brains/
│       ├── mock.mjs       # 离线脚本化大脑（演示与测试用）
│       └── openai.mjs     # OpenAI 兼容接口大脑
├── test/                  # node:test 测试（41 项）
├── examples/esp32-sensor-demo/   # 用于演示的示例工作区（故意留有问题）
└── package.json
```

## 如何扩展

- **加一个新角色**：在 `src/team.mjs` 的 `ROLES` 里加一项（图标、颜色、系统提示词、可用工具）；mock 大脑要跑它的话，再给 `src/brains/mock.mjs` 的 `SCRIPTS` 和 `workerFinal` 各加一条。
- **加一个新工具**：在 `src/tools.mjs` 实现 handler 并加入 `TOOL_DEFS`，再把工具名加进对应角色的 `tools` 列表；沙箱校验请复用 `resolveInside`。
- **换一个模型/供应商**：设置 `AGENT_TEAM_BASE_URL` 与 `AGENT_TEAM_MODEL` 即可；需要自定义协议时参考 `src/brains/openai.mjs` 实现 `plan/act/synthesize`。
- **调预算**：`--concurrency`、`--max-steps`、`--max-tool-calls`、`--max-turns`、`--max-tokens`、`--timeout`。

## 测试覆盖

`npm test` 运行 41 项测试，覆盖：

- 计划校验（重复 id、未知角色、缺失依赖、环、超量）与计划重试；
- DAG 并行、并发上限、依赖顺序、失败级联跳过、worker 抛异常隔离；
- 预算耗尽（工具预算优雅截断、Token 预算跳过汇总降级）、重试、超时、越权工具拒绝；
- 工作区沙箱（目录穿越、绝对路径、只读模式、命令白名单）；
- 报告渲染与 HTML 转义（`<script>`、`javascript:` 链接、`snake_case` 不被斜体规则破坏）；
- OpenAI 大脑的请求结构、usage 映射、非法 JSON/HTTP 5xx 重试、4xx 立即失败；
- CLI 的 `demo` / `roles` / `run` / 参数校验（含子进程端到端）。

## 定位与限制

- **定位**：这是一个约 1500 行的教学/参考级实现，用来把 orchestrator-worker 多智能体的关键构件讲清楚，方便自己改造成贴合业务的小工具；不是要替代 LangGraph、CrewAI 等成熟框架。
- **限制**：单进程单机、运行状态不持久化、工具只覆盖只读文件与白名单命令；`mock` 大脑是脚本化的，只用于演示和测试，不代表真实模型效果；`openai` 模式的真实模型输出质量取决于具体模型。

## License

MIT
