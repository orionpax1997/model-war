/**
 * 旁录开关的解析:一个环境变量三种写法(目录 / `1` / 关闭),而「缺省开」是它现在的性质
 * (2026-12-11 carbon 脚本随失败整份丢失、旁录当时默认关,由关翻开)。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestDumper, dumpDirFrom } from "./request-dump.js";

const DEFAULT_DIR = "/tmp/modelwar-default";

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "modelwar-dump-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("未设置 → 开,用默认目录(缺省开)", () => {
  expect(dumpDirFrom({ value: undefined, defaultDir: DEFAULT_DIR })).toBe(DEFAULT_DIR);
});

it("空串 / 0 / false(不分大小写)→ 关", () => {
  for (const value of ["", "  ", "0", "false", "FALSE"]) {
    expect(dumpDirFrom({ value, defaultDir: DEFAULT_DIR })).toBeUndefined();
  }
});

it("1 / true → 开,用默认目录", () => {
  for (const value of ["1", "true", "TRUE", " true "]) {
    expect(dumpDirFrom({ value, defaultDir: DEFAULT_DIR })).toBe(DEFAULT_DIR);
  }
});

it("其余值当目录用", () => {
  expect(dumpDirFrom({ value: "/var/tmp/want", defaultDir: DEFAULT_DIR })).toBe("/var/tmp/want");
  // 数字 0 / 1 之外的数字没有特判:它们既不是开也不是关,只能当路径,而路径显然不通。
  expect(dumpDirFrom({ value: "2", defaultDir: DEFAULT_DIR })).toBe("2");
});

it("落盘:序号逐条递增,每次发送一份文件", () => {
  const dir = tempDir();
  const dumper = createRequestDumper({ dir, runId: "run-a", slug: "model-x" });

  dumper.write({ attempt: dumper.next(), sentAt: "t1", url: "u", body: { n: 1 } });
  dumper.write({ attempt: dumper.next(), sentAt: "t2", url: "u", body: { n: 2 } });

  expect(existsSync(join(dir, "run-a", "model-x", "request-1.jsonl"))).toBe(true);
  const second = JSON.parse(
    readFileSync(join(dir, "run-a", "model-x", "request-2.jsonl"), "utf8").trim(),
  ) as Record<string, unknown>;
  expect(second).toEqual({ attempt: 2, sentAt: "t2", url: "u", body: { n: 2 } });
});

it("落盘:写不进去不抛,只打一行 stderr(取证是旁路)", () => {
  const dir = tempDir();
  const dumper = createRequestDumper({ dir, runId: "run-b", slug: "model-x" });
  // 把目录占成一个文件:再往里 append 必然失败。
  rmSync(join(dir, "run-b"), { recursive: true, force: true });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(() => {
      dumper.write({ attempt: 1, sentAt: "t", url: "u", body: {} });
    }).not.toThrow();
    expect(stderr).toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
  }
});
