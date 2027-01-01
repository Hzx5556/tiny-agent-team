import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolbox } from "../src/tools.mjs";
import { ToolError } from "../src/util.mjs";

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "tat-tools-"));
  mkdirSync(join(dir, "main"));
  writeFileSync(join(dir, "README.md"), "# Demo\nline one\nline two\n");
  writeFileSync(join(dir, "main", "app.c"), "int main() {\n  // TODO: check\n  return 0;\n}\n");
  const outside = join(dir, "..", "tat-outside-secret.txt");
  writeFileSync(outside, "top secret");
  return { dir, outside };
}

test("read_file / list_dir / search 读取真实工作区内容", async () => {
  const { dir, outside } = makeWorkspace();
  try {
    const box = createToolbox(dir);
    const listing = await box.call("list_dir", { path: "." });
    assert.match(listing, /README\.md/);
    assert.match(listing, /main\//);

    const text = await box.call("read_file", { path: "README.md", start: 2, end: 3 });
    assert.equal(text, "line one\nline two");

    const hits = await box.call("search", { pattern: "TODO" });
    assert.match(hits, /main\/app\.c:2/);
    assert.match(hits, /TODO: check/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});

test("read_file 拒绝目录穿越与工作区外的绝对路径", async () => {
  const { dir, outside } = makeWorkspace();
  try {
    const box = createToolbox(dir);
    await assert.rejects(() => box.call("read_file", { path: "../tat-outside-secret.txt" }), ToolError);
    await assert.rejects(() => box.call("read_file", { path: outside }), ToolError);
    await assert.rejects(() => box.call("list_dir", { path: ".." }), ToolError);
    await assert.rejects(() => box.call("search", { pattern: "secret", path: ".." }), ToolError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});

test("write_file 只能写工作区内；只读模式全部拒绝", async () => {
  const { dir, outside } = makeWorkspace();
  try {
    const box = createToolbox(dir);
    const msg = await box.call("write_file", { path: "notes/todo.md", content: "hello" });
    assert.match(msg, /notes\/todo\.md/);
    assert.equal(await box.call("read_file", { path: "notes/todo.md" }), "hello");

    await assert.rejects(() => box.call("write_file", { path: "../escape.txt", content: "x" }), ToolError);
    await assert.rejects(() => box.call("write_file", { path: outside, content: "x" }), ToolError);

    const readOnly = createToolbox(dir, { writable: false });
    await assert.rejects(() => readOnly.call("write_file", { path: "x.txt", content: "x" }), /只读/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});

test("run_cmd 只允许白名单命令且不经过 shell", async () => {
  const { dir, outside } = makeWorkspace();
  try {
    const box = createToolbox(dir);
    const ok = await box.call("run_cmd", { cmd: "node", args: ["-e", "console.log('hi')"] });
    assert.match(ok, /退出码 0/);
    assert.match(ok, /hi/);

    await assert.rejects(() => box.call("run_cmd", { cmd: "git", args: ["status"] }), /白名单/);
    await assert.rejects(() => box.call("run_cmd", { cmd: "node; rm -rf /" }), /白名单/);
    await assert.rejects(() => box.call("run_cmd", { cmd: "node", args: "not-an-array" }), /字符串数组/);
    await assert.rejects(() => box.call("read_file", {}), /需要 path/);
    await assert.rejects(() => box.call("no_such_tool", {}), /未知工具/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});
