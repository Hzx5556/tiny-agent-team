import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ToolError, truncate } from "./util.mjs";

const SKIP_DIRS = new Set([".git", "node_modules", "runs", "dist", ".next"]);
const BINARY_PROBE_BYTES = 4096;

export const TOOL_DEFS = [
  {
    name: "list_dir",
    description: "列出工作区内某个目录的文件与子目录。",
    args: { path: "目录相对路径，默认 '.'" },
  },
  {
    name: "read_file",
    description: "读取工作区内某个文本文件的内容。",
    args: { path: "文件相对路径", start: "可选，起始行号（从 1 开始）", end: "可选，结束行号（含）" },
  },
  {
    name: "search",
    description: "在工作区的文本文件中按正则/子串搜索，返回匹配的文件、行号与行内容。",
    args: { pattern: "要查找的文本或正则", path: "可选，限定目录，默认 '.'" },
  },
  {
    name: "write_file",
    description: "在工作区内写入或覆盖一个文本文件。",
    args: { path: "文件相对路径", content: "完整文件内容" },
  },
  {
    name: "run_cmd",
    description: "在工作区根目录执行一个白名单内的命令（无 shell）。",
    args: { cmd: "命令名，如 node", args: "字符串数组参数", timeoutMs: "可选超时毫秒数" },
  },
];

/**
 * Create a workspace-jailed toolbox. Every path is resolved inside `workspace`;
 * escapes (`..`, absolute paths outside, other drives) throw ToolError.
 */
export function createToolbox(workspace, options = {}) {
  const root = resolve(workspace);
  if (!existsSync(root)) throw new ToolError(`工作区不存在：${root}`);
  const allowedCommands = new Set(options.allowedCommands ?? ["node", "echo"]);
  const maxReadChars = options.maxReadChars ?? 12000;
  const maxOutputChars = options.maxOutputChars ?? 4000;
  const maxSearchFiles = options.maxSearchFiles ?? 400;
  const writable = options.writable !== false;

  function resolveInside(input, { allowRoot = true } = {}) {
    const raw = typeof input === "string" && input.trim() ? input.trim() : ".";
    if (raw.includes("\0")) throw new ToolError("路径包含非法字符");
    const abs = resolve(root, raw);
    const rel = relative(root, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new ToolError(`路径越界：只允许访问工作区内的文件（收到 ${JSON.stringify(raw)}）`);
    }
    if (!allowRoot && !rel) throw new ToolError("该操作不允许指向工作区根目录");
    return { abs, rel: rel ? rel.split(sep).join("/") : "." };
  }

  function walk(dirAbs, out = [], depth = 0) {
    if (depth > 8 || out.length >= maxSearchFiles) return out;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return out;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      const abs = resolve(dirAbs, entry.name);
      if (entry.isDirectory()) walk(abs, out, depth + 1);
      else if (entry.isFile()) out.push(abs);
      if (out.length >= maxSearchFiles) break;
    }
    return out;
  }

  function readTextFile(abs, displayPath) {
    const buf = readFileSync(abs);
    if (buf.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
      throw new ToolError(`不是文本文件：${displayPath}`);
    }
    return buf.toString("utf8");
  }

  const handlers = {
    async list_dir(args = {}) {
      const { abs, rel } = resolveInside(args.path);
      const entries = readdirSync(abs, { withFileTypes: true }).filter(
        (e) => !e.name.startsWith(".") && !SKIP_DIRS.has(e.name),
      );
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      const lines = entries.slice(0, 200).map((entry) => {
        if (entry.isDirectory()) return `${entry.name}/`;
        const size = statSync(resolve(abs, entry.name)).size;
        return `${entry.name}  (${size} bytes)`;
      });
      return `${rel === "." ? "工作区根目录" : rel}：\n${lines.length ? lines.join("\n") : "（空目录）"}`;
    },

    async read_file(args = {}) {
      if (!args.path) throw new ToolError("read_file 需要 path 参数");
      const { abs, rel } = resolveInside(args.path);
      if (!existsSync(abs) || !statSync(abs).isFile()) throw new ToolError(`文件不存在：${rel}`);
      let text = readTextFile(abs, rel);
      const totalLines = text.split("\n").length;
      if (Number.isInteger(args.start) || Number.isInteger(args.end)) {
        const start = Math.max(1, Number(args.start) || 1);
        const end = Math.min(totalLines, Number(args.end) || totalLines);
        text = text
          .split("\n")
          .slice(start - 1, end)
          .join("\n");
      }
      return truncate(text, maxReadChars);
    },

    async search(args = {}) {
      if (!args.pattern) throw new ToolError("search 需要 pattern 参数");
      const { abs, rel } = resolveInside(args.path);
      let matcher;
      try {
        matcher = new RegExp(args.pattern, "i");
      } catch {
        matcher = new RegExp(args.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      }
      const hits = [];
      for (const file of walk(abs)) {
        const fileRel = relative(root, file).split(sep).join("/");
        let text;
        try {
          if (statSync(file).size > 200_000) continue;
          text = readTextFile(file, fileRel);
        } catch {
          continue;
        }
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (matcher.test(lines[i])) {
            hits.push(`${fileRel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
            if (hits.length >= 50) break;
          }
        }
        if (hits.length >= 50) break;
      }
      const where = rel === "." ? "工作区" : rel;
      return hits.length
        ? `在${where}搜索 /${args.pattern}/，共 ${hits.length} 处匹配：\n${hits.join("\n")}`
        : `在${where}搜索 /${args.pattern}/，没有匹配。`;
    },

    async write_file(args = {}) {
      if (!writable) throw new ToolError("当前工具箱为只读模式");
      if (!args.path) throw new ToolError("write_file 需要 path 参数");
      if (typeof args.content !== "string") throw new ToolError("write_file 需要字符串 content 参数");
      const { abs, rel } = resolveInside(args.path, { allowRoot: false });
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, args.content, "utf8");
      return `已写入 ${rel}（${Buffer.byteLength(args.content, "utf8")} bytes）`;
    },

    async run_cmd(args = {}) {
      const cmd = String(args.cmd ?? "").trim();
      if (!cmd) throw new ToolError("run_cmd 需要 cmd 参数");
      if (!allowedCommands.has(cmd)) {
        throw new ToolError(`命令不在白名单内：${cmd}（允许：${[...allowedCommands].join(", ")}）`);
      }
      const rawArgs = args.args ?? [];
      if (!Array.isArray(rawArgs) || rawArgs.some((a) => typeof a !== "string")) {
        throw new ToolError("run_cmd 的 args 必须是字符串数组");
      }
      const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 5000, 100), 30_000);
      const result = spawnSync(cmd, rawArgs, {
        cwd: root,
        encoding: "utf8",
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (result.error) {
        if (result.error.code === "ENOENT") throw new ToolError(`找不到命令：${cmd}`);
        throw new ToolError(`命令执行失败：${result.error.message}`);
      }
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
      return truncate(`退出码 ${result.status ?? "?"}${result.signal ? `（信号 ${result.signal}）` : ""}\n${output || "（无输出）"}`.trim(), maxOutputChars);
    },
  };

  async function call(name, args = {}) {
    const handler = handlers[name];
    if (!handler) throw new ToolError(`未知工具：${name}（可用：${Object.keys(handlers).join(", ")}）`);
    return handler(args ?? {});
  }

  return { root, call, defs: TOOL_DEFS, allowedCommands };
}

export function toolSummary(tool, args) {
  const a = args ?? {};
  if (tool === "run_cmd") return `${a.cmd ?? ""} ${Array.isArray(a.args) ? a.args.join(" ") : ""}`.trim();
  return `${a.path ?? "."}${a.pattern ? ` pattern=${JSON.stringify(a.pattern)}` : ""}`;
}
