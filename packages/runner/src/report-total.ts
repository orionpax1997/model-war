/**
 * 四格合计的**唯一语义**：`value` 只在「记到的轮数 == 期望轮数」时给值，`recordedTotal` 是
 * 部分小计，记到零轮时两格都是 `null`——**绝不补 0**。
 *
 * 它单独成文件是因为有两个消费者，而它们之间不能成环：归档报告的 token 合计与**估算成本**
 * 必须共用同一句「覆盖不全时给不给值」（各写一份，迟早在这一句上分叉），而估算又要由归档报告
 * 组装。放在 `archive-report.ts` 里，那条 import 就会绕回它自己。
 *
 * 对外导出面不变：`archive-report.ts` 原样再导出这两个名字，调用方的 `import` 不用改。
 */

export type ReportTotal = {
  readonly value: number | null;
  readonly recordedTotal: number | null;
  readonly recordedRounds: number;
  readonly expectedRounds: number;
};

export const total = (values: readonly (number | null)[], expectedRounds: number): ReportTotal => {
  const recorded = values.filter((value): value is number => value !== null);
  const recordedTotal =
    recorded.length === 0 ? null : recorded.reduce((sum, value) => sum + value, 0);
  return {
    value: recorded.length === expectedRounds && expectedRounds > 0 ? recordedTotal : null,
    recordedTotal,
    recordedRounds: recorded.length,
    expectedRounds,
  };
};
