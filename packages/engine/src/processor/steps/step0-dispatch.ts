/**
 * 步 0 · dispatch:构建四方只读快照 → 按 `playerIndex 0..3` 串行执行各执行器的 `loop()`、收集 intents。
 *
 * ── 为什么这一层做预算与异常裁决 ──
 *
 * 因为这是**唯一**一个「策略被执行的时刻」:异常计数、席位暂停调用都发生在这里,
 * 它们管的是「策略跑得跑得动」,而 1–7 那七步管的是「世界怎么变」。两件事混在一步里,
 * 「这个 tick 的异常是谁的」就要靠读控制流才答得出来。
 *
 * ── 为什么四个座位共用一份快照,而不是各拷一份 ──
 *
 * 见 `snapshot/snapshot.ts` 的取舍 3:快照本来就是只读的,隔离由**深拷贝**提供而不是由四份拷贝提供。
 * 多拷三份买不到任何隔离(改不动的是同一个被冻住的对象),只买得到四倍开销。
 *
 * ── 预算与异常为什么不发事件 ──
 *
 * 八种事件由各自的步骤填进自己的槽位(hld §7.5)。**这一步一条事件都不实现**,
 * 所以这一层现在只做「跑四个执行器、按座位收 intents」,裁决与暂停随对应的机制票落地。
 * 收集器在这一层已经是可用的——`exception` 那个具名方法挂在步 0 上,
 * 它在那张票落地时不需要改定序规则,只需要有人调它。
 *
 * ── 观测 → 变更这条路径的接通 ──
 *
 * 执行器的返回载荷带观测。本层在它上面**不重判阈值**:执行器已经算好哪条轨触限了,本层只决定
 * **后果**,而后果按轨名分两条:
 *
 * - `uncaughtException`(唯一一条计异常轨,常量住在 `runner/index.ts` 的
 *   `UNCAUGHT_EXCEPTION_TRACK`)→ 落一条 `count-exception-tick` 变更,累加该座位的
 *   `exceptionTicks`;
 * - 三条预算键(事件 / API / 内存判罚线)→ **只留观测,不写异常计数**:该座位本 tick 的意图
 *   已经在执行器侧置空,这就是全部后果。除此还落一条 `mark-budget-truncation`——它不是判罚,
 *   而是「上一 tick 被截断」这个**读数**的记忆:脚本下一 tick 靠两个只答自己的查询读到它
 *   (见 `runner/index.ts` 的 `LastTickBudget`),读到的份只有自己那一段。
 *
 * 另外两类观测(墙钟软限 / 内存压力)原样转发给观测出口(缺席即静默丢弃)。淘汰不在本层:
 * 它落在步 5 的既有淘汰变更上。
 *
 * ── 淘汰方不再被调用 ──
 *
 * 淘汰方这一 tick 交回空数组、`loop()` 不被执行;但它的单位、资源仍随快照写进后续 tick 的
 * 回放行(hld §4.3 步 5 第四条「状态保留以便重放取证」)。跳过发生在**调用点**而不是执行器里:
 * 沙箱执行器不需要知道「谁出局了」,那是引擎状态的事。
 *
 * ── 硬超时:作废而非判罚(hld §5.3)──
 *
 * 执行器交回一个故障位(`fault`)时,本层**立即停住**:故障座位交回空 intents,后面尚未执行的
 * 座位也不再跑,`context.fault` 置上后 `processTick` 的 reduce 短路(本 tick 不写回放行)。
 * 硬超时使整场作废、不参与判罚(hld §5.3),所以它不能像 `tripped` 那样落成一条
 * 状态变更。
 *
 * **多座位同时故障的合并语义**:座位是**串行**执行的(hld §2.3),而故障一出现就短路,
 * 因此同一 tick 里至多一个座位交回故障。退一步说,将来若出现多种故障值,合并规则也已定死:
 * 取**座位序最靠前者**——串行序里最先发生的那个。今天只有一个常量值(`uncertain-timeout`),
 * 于是合并在类型上无歧义、在实现上就是这一个值。
 */

import type { ScriptExceptionDiagnostic } from "@model-war/replay";
import { UNCAUGHT_EXCEPTION_TRACK, type Observation } from "../../runner/index.js";
import { apply } from "../../driver/apply.js";
import { buildSnapshot } from "../../snapshot/snapshot.js";
import type { PlayerIndex } from "../../world/state.js";
import type { DrainedIntents } from "../intents.js";
import type { Step, TickContext } from "../context.js";

/** 座位下标。固定 0..3;它是**编号**不是参数,所以允许出现在本包里(hld §2.2.3 的浮点禁令与之无关)。 */
const SEATS: readonly PlayerIndex[] = [0, 1, 2, 3];

/** 执行器数组必须按座位下标对齐。少一个或多一个都在装载期事故那一侧,不该静默补一个空的。 */
const runnerOf = (context: TickContext, seat: PlayerIndex) => {
  const runner = context.runners[seat];
  if (runner === undefined) {
    throw new Error(
      `座位 ${String(seat)} 没有执行器:执行器数组必须按 playerIndex 0..3 对齐,长度 4`,
    );
  }
  return runner;
};

/** 只投影真执行器已知轨的有界读数；不重判预算、不转存自由文本轨名。 */
const diagnosticOf = (observation: Observation): ScriptExceptionDiagnostic | undefined => {
  if (observation.track === "uncaughtException") {
    return { category: "uncaught-exception", errorName: observation.errorName ?? "unknown" };
  }
  const category =
    observation.track === "eventTickLimit"
      ? "event-budget"
      : observation.track === "apiCallTickLimit"
        ? "api-budget"
        : observation.track === "memoryTickCeiling"
          ? "memory-budget"
          : undefined;
  if (
    category === undefined ||
    !Number.isSafeInteger(observation.value) ||
    observation.value < 0 ||
    !Number.isSafeInteger(observation.limit) ||
    observation.limit < 0
  ) {
    return undefined;
  }
  return { category, used: observation.value, limit: observation.limit };
};

export const step0Dispatch: Step = (context) => {
  const snapshot = buildSnapshot(context.state);
  // 座位序 = 串行序。串行不是性能选择:四方**串行**执行是 hld §2.3 的规则,沙箱共享宿主状态时
  // 并行执行的结果不可复算,而这一层正是「四方依次拿到同一份只读快照」的那一层。
  let state = context.state;
  // 本层唯一的故障来源。一出现即短路:后面尚未执行的座位也不再跑(本 tick 作废)。
  let fault = context.fault;
  // 预置四格空交回:座位对齐是这一层的不变量,故障 / 淘汰的座位保留空数组(不另造缺席)。
  // 刻意用**下标赋值**而不是 `push`:事件流的唯一出口是收集器,步目录里任何 `.push(` 都会
  // 让「定序规则没有旁路」那条断言变红(`step-order.test.ts`)。
  const drained: DrainedIntents[] = SEATS.map((seat) => ({ seat, intents: [] }));
  for (const seat of SEATS) {
    const player = state.players[seat];
    // hld §4.3 步 5 第四条:淘汰方的 `loop()` 不再执行,但状态保留以便重放取证。
    // 跳过时保留预置的空数组——「这一 tick 什么都不做」本来就有一个合法表示。
    if (fault !== null || (player !== undefined && !player.alive)) {
      continue;
    }
    const runner = runnerOf(context, seat);
    // 交进 guest 的「上一 tick 预算读数」只有截断那一栏——用量由执行器自己量(它才拿得到
    // 事件计数)。取 strictly 上一 tick:上一 tick 没被截断就是 false,不把“更早被截断过”读成
    // “上一 tick 被截断了”。第 0 tick 的 `state.tick - 1` 是 -1,而那一栏恒为 `null`。
    runner.setSnapshot(snapshot, { truncated: state.truncatedAtTick[seat] === state.tick - 1 });
    const output = runner.drainIntents();
    // 观测在缝上**不重判阈值**:每条 `tripped` 按轨名分两条路——只有未捕获异常落成
    // `count-exception-tick`(唯一写入口),三条预算键只留观测、不写状态(见文件头注)。
    // 另外两类原样转发给观测出口(tick 与座位在这一层补齐)。
    for (const observation of output.observations) {
      if (observation.kind === "tripped") {
        if (observation.track === UNCAUGHT_EXCEPTION_TRACK) {
          state = apply(state, context.ruleset.raw, {
            kind: "count-exception-tick",
            seat,
            count: 1,
            track: observation.track,
          });
        } else {
          // 预算三轨:不累加异常,只记下「这一 tick 该座位的意图被作废了」这个时刻。
          // 它不改任何结算结果,只让下一 tick 的脚本读得到——一条读数,不是一条判决。
          state = apply(state, context.ruleset.raw, {
            kind: "mark-budget-truncation",
            seat,
            tick: state.tick,
          });
        }
        // 预算三轨的 `tripped` 也进观测文件:它是那一 tick 被截断的取证读数(match 层的问题清单
        // 读它)。不计异常不等于不留痕。
        const diagnostic = diagnosticOf(observation);
        if (diagnostic !== undefined) {
          context.observations?.record({
            kind: "exception",
            tick: state.tick,
            seat,
            diagnostic,
            ...(context.budget.exceptionTickLimit === undefined
              ? {}
              : {
                  exceptionTickLimit: context.budget.exceptionTickLimit,
                }),
          });
        }
      } else {
        context.observations?.record({
          // 与同 tick 的回放行同号:步 6 写行用的也是未自增的 `state.tick`(见 `step6-emit.ts`)。
          tick: state.tick,
          seat,
          kind: observation.kind,
          track: observation.track,
          value: observation.value,
          limit: observation.limit,
        });
      }
    }
    if (output.fault !== undefined) {
      // 硬超时:交回空 intents(不把半截意图当事实),并在本层停住。不写状态、不判罚。
      fault = output.fault;
      continue;
    }
    drained[seat] = { seat, intents: output.intents };
  }
  return { ...context, state, drained, fault };
};
