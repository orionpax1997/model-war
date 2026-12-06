/**
 * 会话级预算与守卫的单测:边界落在「恰好 80%」上,用量读法借用报告侧那份字段优先级。
 */

import { expect, it } from "vitest";

import {
  AGENT_MAX_STEPS,
  AGENT_TOTAL_WALL_CLOCK_MS,
  CONTEXT_GUARD,
  contextGuardTrips,
  inputTokensOf,
} from "./limits.js";

it("步数与总墙钟是 ADR 定的那两个量级", () => {
  expect(AGENT_MAX_STEPS).toBe(120);
  expect(AGENT_TOTAL_WALL_CLOCK_MS).toBe(1_800_000);
});

it("守卫用一对整数表达 80%:恰好到边界就触发", () => {
  expect(CONTEXT_GUARD).toEqual({ numerator: 4, denominator: 5 });
  expect(contextGuardTrips(7_999, 10_000)).toBe(false);
  expect(contextGuardTrips(8_000, 10_000)).toBe(true);
  expect(contextGuardTrips(0, 10_000)).toBe(false);
  // 大窗口上也精确:1M 的 80% 是 800000。
  expect(contextGuardTrips(799_999, 1_000_000)).toBe(false);
  expect(contextGuardTrips(800_000, 1_000_000)).toBe(true);
});

it("用量读法按报告侧的字段优先级:三家拼写各自读得到", () => {
  expect(inputTokensOf({ prompt_tokens: 11, input_tokens: 22 })).toBe(11);
  expect(inputTokensOf({ input_tokens: 22 })).toBe(22);
  expect(inputTokensOf({ promptTokenCount: 33 })).toBe(33);
});

it("读不到就是 undefined,不冒充 0(那会让守卫永不触发)", () => {
  expect(inputTokensOf(undefined)).toBeUndefined();
  expect(inputTokensOf({})).toBeUndefined();
  expect(inputTokensOf({ prompt_tokens: -1 })).toBeUndefined();
  expect(inputTokensOf({ prompt_tokens: 1.5 })).toBeUndefined();
  expect(inputTokensOf({ prompt_tokens: "11" })).toBeUndefined();
});

it("首条消息的预算那一句不写这两个数:真值只在本文件(它写的是「读数在回显末尾」)", async () => {
  // 这两条数字曾经**同时**写在这里与 `prompts/agent.md` 的「三条硬约束 · 预算」那一句里,
  // 而零构建的门禁读不到那句散文,于是改常量时散文不会被任何判据拉住——模型会照旧读到旧数。
  //
  // 选的是「散文不写数字」这条:`GROSS` 的上限模型真正用得上的不是「上限是多少」,而是
  // 「还剩多少」,而那是每一步回显末尾那一行(`loop.ts` 的 `budgetHint`,由本文件的常量算)。
  // 所以散文只需要说「有两道墙、读数在末尾」,两个数字留在唯一那个家里。
  //
  // 这条断言是那个决定的**机器半边**:谁把数字写回散文,这里就红——不是「不许提预算」,
  // 是不许在散文里另存一份真值。
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const template = readFileSync(
    fileURLToPath(new URL("../../../../prompts/agent.md", import.meta.url)),
    "utf8",
  );
  const budgetLine = template.split("\n").find((line) => line.startsWith("3. **预算**"));
  expect(budgetLine, "首条消息里找不到「三条硬约束 · 预算」那一句").toBeDefined();
  expect(budgetLine).not.toContain(String(AGENT_MAX_STEPS));
  expect(budgetLine).not.toContain("30 分钟");
  // 而它仍要说清读数在哪:删掉数字不能顺带删掉「回显末尾」这件事。
  expect(budgetLine).toContain("回显");
});
