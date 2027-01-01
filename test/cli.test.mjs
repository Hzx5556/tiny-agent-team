import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "src", "cli.mjs");

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8", ...opts });
}

test("cli demo：离线跑通并写出 report.md / report.html / trace.json", () => {
  const outDir = mkdtempSync(join(tmpdir(), "tat-cli-"));
  try {
    const res = runCli(["demo", "--out", outDir, "--quiet"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /统计：4\/4 个子任务完成/);

    for (const file of ["report.md", "report.html", "trace.json"]) {
      assert.ok(existsSync(join(outDir, file)), `应生成 ${file}`);
    }
    const md = readFileSync(join(outDir, "report.md"), "utf8");
    assert.match(md, /运行统计/);
    assert.match(md, /MQTT 主题不一致/);

    const html = readFileSync(join(outDir, "report.html"), "utf8");
    assert.match(html, /Tiny Agent Team · Run Report/);
    assert.match(html, /<strong>阻塞延时<\/strong>/);

    const trace = JSON.parse(readFileSync(join(outDir, "trace.json"), "utf8"));
    assert.equal(trace.plan.length, 4);
    assert.equal(trace.budget.toolCalls, 11);
    assert.ok(trace.events.length >= 20);
    assert.deepEqual(trace.events[0].type, "run.start");
    assert.equal(trace.events.at(-1).type, "run.done");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("cli roles 列出四个内置角色", () => {
  const res = runCli(["roles"]);
  assert.equal(res.status, 0);
  for (const name of ["researcher", "code_auditor", "doc_reviewer", "test_planner"]) {
    assert.match(res.stdout, new RegExp(name));
  }
});

test("cli 参数错误时给出明确提示并以非零退出", () => {
  const noTask = runCli(["run"]);
  assert.equal(noTask.status, 2);
  assert.match(noTask.stderr, /缺少 --task/);

  const badMode = runCli(["demo", "--mode", "magic"]);
  assert.equal(badMode.status, 2);
  assert.match(badMode.stderr, /--mode 只能是/);

  const badCommand = runCli(["wat"]);
  assert.equal(badCommand.status, 2);
  assert.match(badCommand.stdout, /tiny-agent-team/);
});

test("cli run：可指定自定义工作区（临时目录）并用 mock 模式运行", () => {
  const work = mkdtempSync(join(tmpdir(), "tat-ws-"));
  const outDir = mkdtempSync(join(tmpdir(), "tat-out-"));
  try {
    const res = runCli(["run", "--task", "检查这个空项目", "--workspace", work, "--mode", "mock", "--out", outDir, "--quiet"]);
    assert.equal(res.status, 0, res.stderr);
    const md = readFileSync(join(outDir, "report.md"), "utf8");
    assert.match(md, /检查这个空项目/);
    assert.match(md, /运行统计/);
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});
