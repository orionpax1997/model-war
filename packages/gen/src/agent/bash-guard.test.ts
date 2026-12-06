/**
 * `bash` 闸的判据:哪一步被拦、为什么拦、什么**不该**被拦。
 *
 * 断言分三组,对应这条闸的三个失效方向:
 * 1. 该拦的没拦 —— `sed -i` 改交付物 `script.ts` 的几种写法(超出基础形式);
 * 2. 不该拦的拦了 —— `sed -n` 读段、改中间结果、`grep` 提到它;
 * 3. 条款本身 —— 拒绝文案必须点名改用什么,否则被拦之后模型下一步是换个写法再来一次。
 *
 * 第二组比第一组更重要:一道过度拦截的闸会把首条消息教的两步法(`grep -n` → `sed -n 'a,bp'`)
 * 一起打掉,而那条路是完全正当地。
 */

import { describe, expect, it } from "vitest";

import { BASH_GUARD_EXIT_CODE, guardBash } from "./bash-guard.js";

const refused = (command: string): boolean => guardBash(command).kind === "refused";

describe("被拦:sed -i 改交付物", () => {
  it.each([
    ["最基础的一条", "sed -i 's/a/b/' script.ts"],
    ["带工作区前缀", "sed -i 's/a/b/' /workspace/script.ts"],
    ["带备份后缀", "sed -i.bak 's/a/b/' script.ts"],
    ["合并短参(带 -n 之类)", "sed -ni 's/a/b/p' script.ts"],
    ["长参数", "sed --in-place 's/a/b/' script.ts"],
    ["通配全部 .ts", "sed -i 's/a/b/' *.ts"],
    ["通配带前缀", "sed -i 's/a/b/' /workspace/*.ts"],
    ["排在别的段之后", "cd /workspace && sed -i 's/a/b/' script.ts"],
    ["排在分号之后", "cat a; sed -i 's/x/y/' script.ts"],
    ["前面有两个 sed 连发", "sed -i 'a' script.ts\nsed -i 'b' script.ts"],
  ])("%s", (_name, command) => {
    expect(refused(command)).toBe(true);
  });

  it("拒绝文案说的是「改用什么」,不是「你错了」", () => {
    const verdict = guardBash("sed -i 's/a/b/' script.ts");
    expect(verdict.kind).toBe("refused");
    if (verdict.kind !== "refused") return;
    // 三个读者需要的东西:这一步没执行、为什么、改用什么(逐字形状)。
    expect(verdict.message).toContain("没有执行");
    expect(verdict.message).toContain("edit {");
    expect(verdict.message).toContain("oldText");
    // 反证:它不假装自己执行了、也不给一个含糊的「格式不对」。
    expect(verdict.message).not.toContain("格式不对");
  });

  it("退出码与沙箱自己的非零退出分得开", () => {
    expect(BASH_GUARD_EXIT_CODE).toBe(64);
  });
});

describe("放行:不该被这道闸打掉的写法", () => {
  it.each([
    ["读行段(首条消息教的两步法第二步)", "sed -n '10,20p' script.ts"],
    ["读行段带前缀", "sed -n '1,5p' /workspace/script.ts"],
    ["改自己建的中间结果", "sed -i 's/a/b/' /workspace/out.txt"],
    ["改一个不叫交付物的 .ts", "sed -i 's/a/b/' /workspace/draft.ts"],
    ["别的命令里出现 .ts", "grep -n 'sed -i' script.ts"],
    ["没有就地编辑的 sed", "sed 's/a/b/' script.ts"],
    ["一条完全无关的命令", "ls -la /workspace"],
    ["空串", ""],
  ])("%s", (_name, command) => {
    expect(refused(command)).toBe(false);
  });

  it("`grep -n` + `sed -n` 的两步法整体放行", () => {
    // 首条消息里教的那条路必须一直是通的:先定位行号、再取那一小段。
    expect(
      refused("grep -n 'loop' /workspace/script.ts && sed -n '80,120p' /workspace/script.ts"),
    ).toBe(false);
  });
});
