/**
 * 领土分量峰值：逐 tick 扫候选座位的基地/资源/单位造价，取各项最大值。
 *
 * ── 为什么这件事只能在宿主侧做 ──
 *
 * 引擎收官只交回 `finalState` 与 `result` 两条读法，两条都是**终局**的。而淘汰时名下点位
 * 全部回归中立，于是已淘汰者的终局领土分恒为 0——「一个点都没占到」与「占到 5 个点、后来被
 * 打光」在终局读数里完全同形。峰值要的是过程，过程只存在于逐 tick 的 `setSnapshot` 调用点。
 *
 * ── 为什么挂在 `setSnapshot` 而不是回放 sink ──
 *
 * 试跑的 sink 是空函数（`match-run.ts`：试跑不留对局产物），要拿逐 tick 行就得先写一份再解析
 * 回来。而 `setSnapshot` 每 tick 已经带着**完整快照**（`buildSnapshot` 交的是 `state.units` /
 * `state.sites` 的深拷贝，含 `type` 与 `kind`），是同一份事实的更近的取用点。少一次序列化、
 * 少一份中间产物，且不需要引擎知道有人在观测。
 *
 * ── 只记候选座位 ──
 *
 * 与 `actionFacts` / `peakUsage` 同一条纪律：对手座位的领土不是候选的账。座位被淘汰后步 0
 * 不再给它发快照（`step0-dispatch.ts`），于是「观测到淘汰为止」等于观测了整局能观测的部分——
 * 而淘汰那一刻点位已回归中立，峰值不会因此漏掉真实的高点。
 *
 * ── 为什么除了毛值还要记净增 ──
 *
 * 每方**开局就带 1 个基地 + 1 个资源点**（地图的 `sites[].initialOwner`）。于是毛值峰值永远
 * 至少是 `1 基地 / 1 资源 / 6 分`，无论那个脚本做过什么——一个只会站着不动的脚本也能拿到这个
 * 数。盯着毛值看会把「白送的基线」误读成「它占到点」。
 *
 * 所以两项都给：`bases`/`resources` 是**毛值峰值**（「它最多同时握着几个点」），
 * `baseGain`/`resourceGain` 是**净增峰值**（「扣掉开局之后它自己挣到几个」）。前者回答
 * 「局面」，后者回答「这一版做了什么」。只给毛值时 `1/1` 是个常数；只给净增时读不出局面。
 */

import type { TrialTerritoryPeak } from "@model-war/schema";

/** 权重与造价表：与 `terminalSummaryOf` 算 `score` / `territoryScore` 时用的是同一组数。 */
export type TerritoryWeights = {
  readonly baseScore: number;
  readonly resourceScore: number;
  readonly unitCostDivisor: number;
  readonly unitCosts: {
    readonly worker: number;
    readonly melee: number;
    readonly ranged: number;
    readonly cavalry: number;
  };
};

/** 累积器：每 tick 喂一帧快照，最后 `reading()` 取结果。 */
export type TerritoryPeakTracker = {
  /** 每 tick 喂一帧（按 tick 升序，与 `setSnapshot` 同步）。 */
  readonly observe: (snapshot: TerritorySnapshot) => void;
  /** 截至目前的峰值；一帧都没喂过时是 `undefined`（不补零）。 */
  readonly reading: () => TrialTerritoryPeak | undefined;
};

/**
 * 累积器要的那几栏快照。**比引擎的 `Snapshot` 窄**：只要归属、兵种与点位类型，
 * 因此测试可以直接构造，不必造一份完整游戏状态。
 */
export type TerritorySnapshot = {
  readonly tick: number;
  readonly units: readonly { readonly owner: number; readonly type: string }[];
  readonly sites: readonly { readonly owner: number; readonly kind: string }[];
};

/** 兵种名 → 造价。未知兵种按 0 计（规则集是闭集，正常路径不会走到）。 */
const costOfUnit = (weights: TerritoryWeights, type: string): number => {
  switch (type) {
    case "worker":
      return weights.unitCosts.worker;
    case "melee":
      return weights.unitCosts.melee;
    case "ranged":
      return weights.unitCosts.ranged;
    case "cavalry":
      return weights.unitCosts.cavalry;
    default:
      return 0;
  }
};

export const createTerritoryPeakTracker = (
  seat: number,
  weights: TerritoryWeights,
): TerritoryPeakTracker => {
  let bases = 0;
  let resources = 0;
  let units = 0;
  let baseGain = 0;
  let resourceGain = 0;
  // 开局基线：只在第一帧记一次。之后所有「净增」都与它相减。
  let baselineBases = 0;
  let baselineResources = 0;
  let seen = false;
  let territoryScore = 0;
  // 峰值首次出现的 tick。用 `>` 而不是 `>=`：取「第一次到最高」的那一刻，
  // 让「它多早就起来了」这件事读得出来；同分不覆盖。
  let peakTick = 0;

  return {
    observe: (snapshot) => {
      let baseCount = 0;
      let resourceCount = 0;
      for (const site of snapshot.sites) {
        if (site.owner !== seat) continue;
        if (site.kind === "base") baseCount += 1;
        else if (site.kind === "resource") resourceCount += 1;
      }
      let unitCost = 0;
      for (const unit of snapshot.units) {
        if (unit.owner !== seat) continue;
        unitCost += costOfUnit(weights, unit.type);
      }
      const unitScore = Math.floor(unitCost / weights.unitCostDivisor);
      const total =
        weights.baseScore * baseCount + weights.resourceScore * resourceCount + unitScore;

      if (!seen) {
        baselineBases = baseCount;
        baselineResources = resourceCount;
        seen = true;
      }
      // 净增按「比开局多几个」算，下限 0：丢了开局那一个不算「负挣」。
      const baseDelta = Math.max(0, baseCount - baselineBases);
      const resourceDelta = Math.max(0, resourceCount - baselineResources);

      if (baseCount > bases) bases = baseCount;
      if (resourceCount > resources) resources = resourceCount;
      if (unitScore > units) units = unitScore;
      if (baseDelta > baseGain) baseGain = baseDelta;
      if (resourceDelta > resourceGain) resourceGain = resourceDelta;
      if (total > territoryScore) {
        territoryScore = total;
        peakTick = snapshot.tick;
      }
    },
    reading: () =>
      seen
        ? { bases, resources, units, baseGain, resourceGain, territoryScore, tick: peakTick }
        : undefined,
  };
};
