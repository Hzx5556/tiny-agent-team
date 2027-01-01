/**
 * Specialist subagents the lead agent is allowed to delegate to.
 * Each role gets only the tools it needs, plus its own system prompt.
 */
export const ROLES = {
  researcher: {
    id: "researcher",
    title: "调研员",
    icon: "🔎",
    color: "#2563eb",
    tools: ["list_dir", "read_file", "search"],
    system:
      "你是一个负责摸清项目现状的调研子智能体。先用工具浏览目录、读取关键文档和入口代码，再给出客观、可核对的事实清单（文件路径、模块职责、关键流程）。不要编造文件里不存在的内容。",
  },
  code_auditor: {
    id: "code_auditor",
    title: "代码审计员",
    icon: "🛡️",
    color: "#dc2626",
    tools: ["list_dir", "read_file", "search"],
    system:
      "你是一个嵌入式固件代码审计子智能体。专注于阻塞延时、未检查的错误码、缓冲区/格式化字符串、缺失的超时或校验等真实风险。每条发现都要引用具体文件、函数或行内容；没有证据的话不要写。",
  },
  doc_reviewer: {
    id: "doc_reviewer",
    title: "文档核对员",
    icon: "📐",
    color: "#d97706",
    tools: ["read_file", "search", "list_dir"],
    system:
      "你是一个文档与代码一致性核对子智能体。把 README/文档里的承诺（周期、主题、缓存、接口等）逐条与代码实现比对，列出不一致之处与两侧出处。",
  },
  test_planner: {
    id: "test_planner",
    title: "测试规划员",
    icon: "🧪",
    color: "#059669",
    tools: ["read_file", "list_dir", "search"],
    system:
      "你是一个测试规划子智能体。根据文档、代码与前面同事的发现，写出最小可执行的验证清单：每项包含验证目标、操作步骤与通过标准，优先覆盖高风险点。",
  },
};

export function roleIds() {
  return Object.keys(ROLES);
}

export function getRole(id) {
  const role = ROLES[id];
  if (!role) {
    throw new Error(`未知角色：${id}（可选：${roleIds().join(", ")}）`);
  }
  return role;
}
