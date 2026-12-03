/**
 * 额度临期的那一句话:一个会话只剩最后一次 `evaluate` / `probe` 时,回显必须直说。
 *
 * ── 为什么这句话住在 schema,而不是印它的那两处 ──
 *
 * 它有两个**进程**:gen 侧的宿主服务(`host/evaluate-service.ts` / `host/probe-service.ts`)与
 * `apps/cli` 的试跑入口(`trial/trial.ts` 的探针成功档——那段文案跑在子进程里,`第 N/M 次`
 * 由 `--probe-call` / `--probe-limit` 带下去)。两处写同一句话 = 两处会漂,而漂的形状最难发现:
 * 被拒那一档说「最后一次机会」、成功那一档不说,模型于是只在失败里看见临期。
 *
 * 依赖方向只有 gen → schema、cli → schema 两条,所以这句话只能住在这里(与
 * `EVALUATE_CALL_LIMIT` / `PROBE_CALL_LIMIT` 同一格理由:两个读者在两个包里)。
 *
 * ── 它为什么是**祈使**,不是陈述 ──
 *
 * 陈述句「还剩 1 次」真档里给过(`第 N/M 次`从第二轮起就在回显里),而模型给出的答案是攒着:
 * 最后 32 轮零 `evaluate`,8 次 `write` 白烧 73,869 token(占总量 50.9%)。它缺的不是读数,
 * 是「现在就用」这条带后果的命令。所以这句话说的是**不用会怎样**(作废),而不是「还剩几次」。
 */

/**
 * 这次调用之后还剩几次额度(`call` 是**这一次**的序号,dispatcher 在调用服务之前就 +1)。
 *
 * 负数按 0 收:被拒的那一次不该让读数变成负的(「还剩 -1 次」会被读成还有额度)。
 *
 * 不导出:两个读者只用下面那句成句的结果,「还剩几次」是它的中间量——把中间量也放出去
 * 等于给「再写一份分档判断」开了个口。
 */
const quotaRemainingOf = (call: number, limit: number): number => Math.max(0, limit - call);

/**
 * 额度临期的那一句;还宽裕时是空串(不缀)。
 *
 * 只差最后一次(`limit - call === 1`)与这一发就是最后一次(`limit - call === 0`)两档要说,
 * 其余时候这句话每天都要占一行上下文,而它在还剩好几次时没有行动价值。
 *
 * 两档都带「最后一次机会」这四个字:模型读的是这一格的字面,而不是自己数差值——`第 N/M 次`
 * 里的那个 M 在真档里被读过、但没被换算成「所以这是我最后的机会」。
 */
export const quotaLastChanceNote = (call: number, limit: number): string => {
  const remaining = quotaRemainingOf(call, limit);
  if (remaining > 1) return "";
  return remaining === 1
    ? "额度只剩最后一次机会,现在不用就作废"
    : "这是最后一次机会,用完就作废(再调会被直接拒)";
};
