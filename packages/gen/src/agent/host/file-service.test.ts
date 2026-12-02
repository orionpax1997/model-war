/**
 * `write` / `edit` 服务:原子性、块级点名与回显口径。
 *
 * 四条判据,每条都配一个反面:
 * 1. **只认一个文件**——路径由工作区拼,入参里没有第二处地址(派生事实:两次调用之间模型读到
 *    的就是上一次写下的字节);
 * 2. **同一份快照、全命中或零写入**——多块互不影响,任一块对不上则文件字节一个不变;
 * 3. **失败点名第几块 + 为何**(`not found` / `matched Kx, ambiguous` / `overlaps`),并且一条
 *    调用里报全部出问题的块;
 * 4. **回显是读数不是转储**——`N chars, M lines` 与落盘字节用同一条式子算,块数照实报。
 *
 * 断言的只有外部可观察:文件字节、回显文本、`isError` / `exitCode`。不碰内部函数名与实现路径。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { editScript, writeScript } from "./file-service.js";

const workspaces: string[] = [];

/** 一个临时工作区。给 `source` 就先落一份 `script.ts`(模拟「上一轮写过了」)。 */
const workspace = (source?: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "model-war-file-test-"));
  workspaces.push(dir);
  if (source !== undefined) writeFileSync(join(dir, "script.ts"), source, "utf8");
  return dir;
};

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scriptPath = (dir: string): string => join(dir, "script.ts");
const readScript = (dir: string): string => readFileSync(scriptPath(dir), "utf8");

/** 回显里那对读数的口径:与 `file-service.ts` 的头注逐字同源(`split` 式,末尾换行多算一行)。 */
const measureOf = (content: string): { readonly chars: number; readonly lines: number } => ({
  chars: content.length,
  lines: content.split("\n").length,
});

const wroteEcho = (content: string): string => {
  const { chars, lines } = measureOf(content);
  return `Successfully wrote /workspace/script.ts (${String(chars)} chars, ${String(lines)} lines).\n`;
};

const editedEcho = (blocks: number, content: string): string => {
  const { chars, lines } = measureOf(content);
  return `Successfully edited /workspace/script.ts (${String(blocks)} blocks, ${String(chars)} chars, ${String(lines)} lines).\n`;
};

describe("write:整份覆盖", () => {
  it("新建文件成功,回显的 N/M 与落盘字节同一条口径", async () => {
    const dir = workspace();
    // 带一个中文字符:回显里的 chars 是**字符数**(UTF-16 码元),不是字节数——两者在这里不相等,
    // 所以这条同时钉住了「报的是哪一个数」。
    const content = "// 注释\nconst a = 1;\n";
    const outcome = await writeScript({ workspaceDir: dir, content });

    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stderr).toBe("");
    expect(outcome.stdout).toBe(wroteEcho(content));
    expect(readScript(dir)).toBe(content);

    const bytes = readFileSync(scriptPath(dir));
    expect(bytes.length).toBe(Buffer.byteLength(content, "utf8"));
    expect(bytes.length).not.toBe(content.length);
    // 末尾换行按 `split("\n")` 的口径多算一行:两行正文 + 末尾换行 = 3。
    expect(measureOf(content).lines).toBe(3);
  });

  it("覆盖已有文件:旧内容更长时不留旧尾巴", async () => {
    const dir = workspace("const 旧的一行;".repeat(20));
    const content = "const a = 1;\n";
    const outcome = await writeScript({ workspaceDir: dir, content });

    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(content);
    expect(readScript(dir)).not.toContain("旧的一行");
  });

  it("自动建父目录:工作区根不存在时也写得下去(`mkdir -p` 语义)", async () => {
    const root = workspace();
    const dir = join(root, "还没建过的", "子目录");
    const content = "const a = 1;\n";

    const outcome = await writeScript({ workspaceDir: dir, content });

    expect(outcome.exitCode).toBe(0);
    expect(existsSync(scriptPath(dir))).toBe(true);
    expect(readScript(dir)).toBe(content);
  });
});

describe("edit:同一份快照,全命中才落盘", () => {
  it("单块成功:文件是替换后的字节,回显带块数与读数", async () => {
    const dir = workspace("const a = 1;\nconst b = 2;\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;", newText: "const a = 42;" }],
    });

    const edited = "const a = 42;\nconst b = 2;\n";
    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(editedEcho(1, edited));
    expect(readScript(dir)).toBe(edited);
  });

  it("多块互不影响:后一块匹配的是原文,不是前一块改过之后的内容", async () => {
    const dir = workspace("alpha\nbeta\n");
    // 若按顺序串行应用,第 1 块会把 `alpha` 变成 `beta`,`beta beta` 于是有歧义;
    // 同一份快照上它只有一处,两块各改各的。
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "alpha", newText: "beta" },
        { oldText: "beta", newText: "gamma" },
      ],
    });

    const edited = "beta\ngamma\n";
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(editedEcho(2, edited));
    expect(readScript(dir)).toBe(edited);
  });

  it("文件不存在:回一条明确的失败,并且不创建文件", async () => {
    const dir = workspace();
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "a", newText: "b" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stdout).toBe("");
    expect(outcome.stderr).toContain("/workspace/script.ts 不存在");
    expect(outcome.stderr).toContain("先用 write");
    expect(existsSync(scriptPath(dir))).toBe(false);
  });

  it("not found:点名 block N,文件字节一个不变", async () => {
    const dir = workspace("const a = 1;\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "const a = 1;", newText: "const a = 2;" },
        { oldText: "const 不存在 = 3;", newText: "const b = 3;" },
      ],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("block 2: not found");
    expect(outcome.stderr.split("\n")[0]).toBe("block 2: not found");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("歧义:`oldText` 出现两次就报 matched 2x,文件字节一个不变", async () => {
    const dir = workspace("x\nx\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "x", newText: "y" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("block 1: matched 2x, ambiguous");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("交叉或嵌套:两块都点名,文件字节一个不变", async () => {
    const dir = workspace("abcdef\n");
    const before = readFileSync(scriptPath(dir));

    const crossed = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "abcd", newText: "X" },
        { oldText: "cdef", newText: "Y" },
      ],
    });
    expect(crossed.isError).toBe(true);
    expect(crossed.stderr).toContain("block 1: overlaps block 2");

    const nested = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "abcd", newText: "X" },
        { oldText: "cd", newText: "Y" },
      ],
    });
    expect(nested.isError).toBe(true);
    expect(nested.stderr).toContain("block 1: overlaps block 2");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("相邻不重叠:前一块的 `newText` 紧接着后一块的 `oldText` 也算合法", async () => {
    const dir = workspace("ABC\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "A", newText: "X" },
        { oldText: "B", newText: "Y" },
      ],
    });

    expect(outcome.isError).toBeUndefined();
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe("XYC\n");
  });

  it("多条失败一次报全:第一条是最靠前的那块", async () => {
    const dir = workspace("x\nx\n");
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [
        { oldText: "根本没有", newText: "a" },
        { oldText: "x", newText: "b" },
      ],
    });

    const lines = outcome.stderr.trimEnd().split("\n");
    expect(lines[0]).toBe("block 1: not found");
    expect(lines[1]).toBe("block 2: matched 2x, ambiguous");
  });
});

describe("edit:异形参数归一", () => {
  const source = "const a = 1;\nconst b = 2;\n";
  const edited = "const a = 42;\nconst b = 2;\n";

  it("声明里的规范数组", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;", newText: "const a = 42;" }],
    });
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(edited);
  });

  it("`edits` 是一段 JSON 字符串", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: JSON.stringify([{ oldText: "const a = 1;", newText: "const a = 42;" }]),
    });
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(edited);
  });

  it("`edits` 是单个对象(没有包成数组)", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: { oldText: "const a = 1;", newText: "const a = 42;" },
    });
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(edited);
  });

  it("顶层摊开的 `{oldText, newText}`", async () => {
    const dir = workspace(source);
    // 接线方把解析后的 arguments 摊进来:`edits` 缺席,两块文本在顶层。
    const outcome = await editScript({
      workspaceDir: dir,
      oldText: "const a = 1;",
      newText: "const a = 42;",
    });
    expect(outcome.exitCode).toBe(0);
    expect(readScript(dir)).toBe(edited);
  });

  it("`edits` 数组与顶层摊开同时出现时两块都在(不静默丢一半)", async () => {
    const dir = workspace(source);
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;", newText: "const a = 42;" }],
      oldText: "const b = 2;",
      newText: "const b = 3;",
    });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe(editedEcho(2, "const a = 42;\nconst b = 3;\n"));
    expect(readScript(dir)).toBe("const a = 42;\nconst b = 3;\n");
  });
});

describe("edit:归一失败是可读的失败,不是抛", () => {
  it("`edits` 是数字", async () => {
    const dir = workspace("const a = 1;\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({ workspaceDir: dir, edits: 42 });

    expect(outcome.isError).toBe(true);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("edit:");
    expect(outcome.stderr).toContain("42");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("数组项缺 `newText`(点名第几块)", async () => {
    const dir = workspace("const a = 1;\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const a = 1;" }, { oldText: "a", newText: "b" }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("第 1 块");
    expect(outcome.stderr).toContain("newText");
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });

  it("解析不了的 JSON 字符串", async () => {
    const dir = workspace("const a = 1;\n");
    const outcome = await editScript({ workspaceDir: dir, edits: "[{oldText: nope" });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("JSON 字符串");
  });

  it("块上多余键被点名:与声明面的 `additionalProperties: false` 同一口径", async () => {
    // 曾经这里写的是「多余键不影响落盘」,而工具声明里那块写的是 `additionalProperties: false`——
    // 同一个事实两个家,而模型只能看见回显。以声明面为准:多余键回一句可读的失败。
    const dir = workspace("ab\n");
    const before = readFileSync(scriptPath(dir));
    const outcome = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "a", newText: "X", extra: 1 }],
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.stderr).toContain("第 1 块");
    expect(outcome.stderr).toContain("多余");
    expect(outcome.stderr).toContain("extra");
    // 零改写:全命中才落盘。
    expect(readFileSync(scriptPath(dir)).equals(before)).toBe(true);
  });
});

describe("两次连续调用看到的是同一份文件", () => {
  it("第 2 次 `edit` 匹配到的就是第 1 次写下的字节", async () => {
    const dir = workspace();
    const written = "const a = 1;\nconst b = 2;\n";
    const first = await writeScript({ workspaceDir: dir, content: written });
    expect(first.exitCode).toBe(0);

    const changed = "const a = 1;\nconst b = 3;\n";
    const second = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const b = 2;", newText: "const b = 3;" }],
    });
    expect(second.exitCode).toBe(0);
    expect(readScript(dir)).toBe(changed);

    // 加一步反向校验:`oldText` 用第 1 次写下、第 2 次已改掉的那一段,必须 `not found`。
    const third = await editScript({
      workspaceDir: dir,
      edits: [{ oldText: "const b = 2;", newText: "const b = 4;" }],
    });
    expect(third.isError).toBe(true);
    expect(third.stderr).toContain("block 1: not found");
    expect(readScript(dir)).toBe(changed);
  });
});
