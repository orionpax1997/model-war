/**
 * 资源曲线摘要：逐 tick 采候选座位的资源池，压成「最低 / 最高 / 最长停滞 / 采样窗口」四个数。
 *
 * ── 为什么这件事只能在宿主侧做 ──
 *
 * 引擎收官只交回 `finalState` 与 `result`，两条都是**终局**的。而「钱花不出去」与「从头到尾
 * 没钱」在终局读数里同形（都是很小的数），下一版该改的东西却相反：前者要接上产能，后者要先
 * 解决收入。把两种局面分开需要过程，过程只存在于逐 tick 的 `setSnapshot` 调用点上。
 *
 * ── 为什么挂在 `setSnapshot` 而不是回放 sink ──
 *
 * 试跑的 sink 是空函数（`match-run.ts`：试跑不留对局产物），要拿逐 tick 行就得先写一份再解析
 * 回来。而 `setSnapshot` 每 tick 已经带着完整快照（含 `players[].resources`），是同一份事实的
 * 更近的取用点。与 `territory-peak.ts` 同一个理由、同一处挂点。
 *
 * ── 采样窗口到哪儿为止 ──
 *
 * 步 0 在候选座位被淘汰后**不再给它发快照**（`step0-dispatch.ts`），于是采样窗口就是「它还活着、
 * 还被调度的那些 tick」。窗口到淘汰为止而不是到收官为止，这是**有意**的：淘汰之后它的资源再也
 * 不会变（不再执行意图），把那段静止算进「最长停滞」只会得到「淘汰后到收官有多久」，那不是
 * 这个读数要回答的问题。窗口有多长由 `observedTicks` 如实交代。
 *
 * ── 不补收官那一帧（与 `territory-peak` 的差别） ──
 *
 * 领土峰值在 `completed` 时补采 `finalState` 那一帧，因为峰值取最大、漏掉最后一刻会把峰低估。
 * 这里不补：补的话会给曲线末尾接上一帧距离上一帧可能几百 tick 的读数，而「停滞」量的是**相邻
 * 两次采样**，那一帧会被读成一段根本没被观测过的静止。宁可少一帧也要窗口连续。
 *
 * ── 只记候选座位 ──
 *
 * 与 `actionFacts` / `peakUsage` / `territoryPeak` 同一条纪律：对手座位的经济不是候选的账。
 */

import type { TrialResourceCurve } from "@model-war/schema";

/**
 * 累积器要的那几栏快照。**比引擎的 `Snapshot` 窄**：只要每个座位的资源读数，
 * 因此测试可以直接构造，不必造一份完整游戏状态。
 */
export type ResourceCurveSnapshot = {
  readonly players: readonly { readonly resources: number }[];
};

/** 累积器：每 tick 喂一帧快照，最后 `reading()` 取摘要。 */
export type ResourceCurveTracker = {
  /** 每 tick 喂一帧（按 tick 升序，与 `setSnapshot` 同步）。 */
  readonly observe: (snapshot: ResourceCurveSnapshot) => void;
  /** 截至目前摘要；一帧都没喂过时是 `undefined`（不补零）。 */
  readonly reading: () => TrialResourceCurve | undefined;
};

export const createResourceCurveTracker = (seat: number): ResourceCurveTracker => {
  let samples = 0;
  let lowest = 0;
  let highest = 0;
  // 当前这一段「读数没变」已经持续了几次、以及历史上最长的那一段。
  let stagnantRun = 0;
  let longestStagnationTicks = 0;
  let previous: number | undefined;

  return {
    observe: (snapshot) => {
      const resources = snapshot.players[seat]?.resources;
      // 座位不在快照里（形状坏掉的输入）不当作一帧：宁可少一帧，也不把这个未知读成 0。
      if (resources === undefined) return;
      if (samples === 0) {
        lowest = resources;
        highest = resources;
      } else {
        if (resources < lowest) lowest = resources;
        if (resources > highest) highest = resources;
        // 「停滞」= 相邻两次采样相同。第一次采样没有前一帧，所以从第二次才开始数。
        stagnantRun = resources === previous ? stagnantRun + 1 : 0;
        if (stagnantRun > longestStagnationTicks) longestStagnationTicks = stagnantRun;
      }
      previous = resources;
      samples += 1;
    },
    reading: () =>
      samples === 0
        ? undefined
        : { min: lowest, max: highest, longestStagnationTicks, observedTicks: samples },
  };
};
