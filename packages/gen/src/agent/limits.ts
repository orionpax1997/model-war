/**
 * 会话级预算:步数、总墙钟、上下文守卫。**这几个数字的真源就是这里**——身份清单
 * (`agent/identity.ts`)从这里取,`rulesets/*.json` 不掺和(那里管对局规则与数值)。
 *
 * ── 为什么它们不是可调参数,而是身份 ──
 *
 * 上限改一次,模型面对的世界就变了:档案结构完全一样、读侧照读,但「几步
 * 用完」「一次能看多少字节」全变了。所以它们进 `harnessDigest`,改一次即断代——这不是缺陷,
 * 是「换 harness」的定义。回填方向只有一条:实测之后改这里的数,而不是放松判据。
 *
 * ── 单步墙钟不在这里 ──
 *
 * 它属于执行器(`sandbox/execute.ts` 的 `DEFAULT_STEP_WALL_CLOCK_MS`),而且**不是 deadline**
 * :它只用于杀 `sleep 999` 这类挂起,取值不该影响成绩判读。身份清单引用那一份,
 * 不在这里再写一个。
 */

import { USAGE_READING_PATHS } from "@model-war/schema";

import { isRecord } from "../record.js";

/**
 * 会话的步数上限。一步 = 一次模型调用 = 一条过程记录条目。
 *
 * ── 散文里不再拄这个数 ──
 *
 * `prompts/agent.md` 的「三条硬约束 · 预算」那一句**不写具体的步数与分钟数**:模型真正用得上的
 * 读数不是「上限是多少」,而是「还剩多少」——而那是每一步回显末尾那一行(`loop.ts` 的
 * `budgetHint`,服务端从本文件的常量算)。散文写死「最多 120 步」只是那个数的**第二份手写**:
 * 零构建的门禁读不到它,于是改常量而散文不跟,模型就会照旧读到旧数。
 *
 * 本仓已有先例把散文与常量绑上(`packages/tools/src/prompt-tools.ts` 的 `probeCountFindings`
 * 把「前 N 场」绑到 `PROBE_MATCH_LIMIT`)。这里选的是另一条路,**因为它更便宜**:那句散文
 * 要说的是「有两道墙,读数在回显末尾」,而不是两个数——两个数在回显里本来就有,写进散文只是一份
 * 不会被读数纠正的陈述。删掉它之后「两处必须一起改」这件事就不存在了,
 * 不需要再加一条只为了拉住一份多余陈述的门禁。
 *
 * 它也是 loop 里那句预算读数的一半(`agent/loop.ts` 的 `budgetReadingAt`):读数报剩余墙钟与
 * 剩余步数,**比例**分档由 `BUDGET_PRESSURE_RATIO` 给,这里不写第二份「还剩几步才提醒」。
 */
export const AGENT_MAX_STEPS = 120;

/**
 * 会话的总墙钟上限(毫秒):一小时。
 *
 * 2026-12-11 由三十分钟放长一倍:慢上游在三十分钟里走不完常规节奏——carbon 经 zen
 * 非流式实测约 90 秒一步,第 19 步写完脚本时墙钟已尽,整场在评估前丢弃。放长到一小时
 * 后快模型仍是步数墙先撞(120 步),慢模型多出一倍的真实工作时间;它与步数是两项
 * **硬约束**的性质不变:任一用尽即停,而停下不决定落档。
 *
 * 这个数**只有一个家**:`prompts/agent.md` 不写它(理由见 `AGENT_MAX_STEPS` 的头注)。模型读到的
 * 是「剩余墙钟 N 分 NN 秒」那一行——那是这个常量减掉 active 耗时的差。
 *
 * ── 它是 loop 里那句读数的**主**数 ──
 *
 * 步数是这一行的次要信息:真档里没有一场会话撞到步数墙,而第 32 轮之后一直改脚本
 * 的那段正是被这个把门人关掉的。所以 `agent/loop.ts` 的 `budgetHint` 先报剩余墙钟、后报剩余
 * 步数——顺序不是排版,是「哪一道墙真的会来」的排序。
 */
export const AGENT_TOTAL_WALL_CLOCK_MS = 60 * 60 * 1_000;

/**
 * 上下文守卫的比例:**80%**,用一对整数表达。
 *
 * 用整数而不是 `0.8`,是为了让判据落在 `inputTokens × 5 ≥ contextLength × 4` 这种精确比较上——
 * 浮点比例在边界上会给出一个「差一 token」说不清的结果,而这条判据的全部用处就是边界。
 */
export const CONTEXT_GUARD = { numerator: 4, denominator: 5 } as const;

/**
 * 守卫是否触发:上一轮的精确输入用量已经到窗口的 80%。
 *
 * 用上一轮的读数而不是估算,理由在 :估算会把「再发一次大概多少 token」变成第二个
 * 会漂的真相,而这个数端点每次都告诉了我们。它的定位是**逻辑兜底**(会话持续整读大文件时
 * 本可以本地判掉的一次 400),不是主约束。
 */
export const contextGuardTrips = (inputTokens: number, contextLength: number): boolean =>
  inputTokens * CONTEXT_GUARD.denominator >= contextLength * CONTEXT_GUARD.numerator;

/**
 * 从一次响应的原始用量里读「输入 token 数」。
 *
 * 读法**借用报告侧的同一份字段优先级**(`USAGE_READING_PATHS.input`,真源在 schema):同一份
 * 原始 usage,loop 与报告读出的必须是同一个数,否则守卫的触发点会与事后复核对不上。读不到就
 * `undefined`——那一步不触发守卫,而不是当成 0。
 */
export const inputTokensOf = (usage: unknown): number | undefined => {
  if (!isRecord(usage)) {
    return undefined;
  }
  for (const key of USAGE_READING_PATHS.input) {
    const value = usage[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
};

/**
 * 会话总墙钟已到点:进行中的模型调用被中止。
 *
 * ── 为什么是一个类型,而不是一句错误文本 ──
 *
 * 终止原因要落在 `wall-clock` 上,而不是 `transport`。两者在诊断与处置上是
 * 两件事:传输重试耗尽值得看状态码与退避账,而预算用完了只说明「这场会话跑得太久」——重跑一次
 * 同样的会话不会更好,多给时间才会。loop 只认这一个类型,不去解析错误文本(文本是给人读的)。
 */
export class WallClockExhausted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WallClockExhausted";
  }
}
