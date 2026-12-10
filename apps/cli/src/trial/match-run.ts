/**
 * 试跑单场：runner 记录触限/调用载荷，宿主只读出口记录实际结算效果。
 * 两类事实只聚合候选座位；旧 score-source 快照 tracker 保留原口径。
 *
 * ── 为什么记录器包在 runner 外面，而不是改引擎 ──
 *
 * `tripped` 观测在步 0 被转成状态变更（累加 `exceptionTicks`），不进观测出口；
 * `executeMatch` 也不交回 `finalState`——走既有装载路径拿不到"第几 tick、哪项预算、
 * 超了多少"的明细。而试跑要的恰好是明细，不是胜负。所以记录器搭在缝的**调用点**上：
 * 经 `setSnapshot` 拿 tick（与步 0 同源），经 `drainIntents` 的返回载荷拿轨名/读数/上限，
 * 不动判定。实际结算效果经 `runMatch.actionEffects` 独立收集，不从快照倒推。
 *
 * ── 记不记与判不判是两件事 ──
 *
 * 这里记下**全部** `tripped`（含对手座位、含预算三轨）；"拦不拦"由 `trial.ts`
 * 的 `verdictOfTrips` 按"候选座位 + 未捕获异常那一条轨"收窄——预算触限只作废那一 tick 的意图、
 * 不判负，所以只留痕、不进结论。调用方（入口脚本）把被忽略的触限打到 stderr，不影响结论。
 *
 * 回放行直接丢弃：试跑要的只是一条结论与首触明细，重跑可复现，不留对局产物。
 *
 * ── 占用读数：只对候选座位聚合，且只披露 ──
 *
 * 执行器每 tick 在返回载荷里带一行 `peakUsage`（这一 tick 用了多少），记录器逐 tick 取更坏值。
 * 它是**只披露**的读数，与 `tripped` 走的那条判定链不相交：`verdictOfTrips` 的零容忍规则
 * 一个字不改，这里也不产出任何能被判定读到的形状。
 *
 * 只聚合**候选座位**：对手座位的占用不是候选的账——与 `verdictOfTrips` 把触限收窄到候选座位、
 * `score-source` 的 tracker 只认 `owner` 是同一条纪律。
 *
 * ── 资源曲线与经济死亡：一个走逐 tick 采样，一个走终局闩 ──
 *
 * 资源曲线要的是过程（「钱花不出去」与「从头到尾没钱」在终局读数里同形），所以它和领土峰值
 * 一样挂在 `setSnapshot` 上逐 tick 采（`resource-curve.ts`）。经济死亡要的是一个**时刻**，
 * 而引擎已经把它记在 `finalState.economyDeadAtTick`（每席每局至多一条的闩，`step4-object-tick.ts`
 * 在四段结算之后按座位升序判），于是这里不另开采集口，直接在收官那一帧读它：
 * 作废场没有终局，那一栏因此**缺席**（未知），而不是 `null`（没发生）。
 */

import { runMatch, type RunMatchParams } from "@model-war/engine";
import {
  TRIAL_CANDIDATE_SEAT,
  type ReplaySeat,
  type TrialResourceCurve,
  type TrialTerminalSummary,
  type TrialTerritoryPeak,
} from "@model-war/schema";

import { terminalSummaryOf } from "./terminal-summary.js";
import { createResourceCurveTracker, type ResourceCurveTracker } from "./resource-curve.js";
import {
  createTerritoryPeakTracker,
  type TerritoryPeakTracker,
  type TerritoryWeights,
} from "./territory-peak.js";

import {
  mergePeakUsage,
  peakUsageOf,
  type PeakUsageAccumulator,
  type PeakUsageReading,
} from "./peak-usage.js";
import type { RecordedTrip } from "./trial.js";
import {
  createScoreSourceTracker,
  createActionFactsTracker,
  type TrialActionReading,
  type ScoreSourceReading,
  type ScoreSourceSnapshot,
} from "./score-source.js";

type TrialRunner = RunMatchParams["runners"][number];

/** 单场的试跑结论：记下的全部触限，以及作废故障（墙钟硬超时那条轨）。 */
export type TrialMatchOutcome = {
  readonly trips: readonly RecordedTrip[];
  /** 候选座位的「无得分来源」读数（只观测，不参与判定）。 */
  readonly scoreSource: ScoreSourceReading;
  /** 仅候选座位；这里尚未绑定实际 JS/hash/seed。 */
  readonly actionFacts: TrialActionReading;
  /** 仅 completed 有真实终局；作废未知，不补零。 */
  readonly terminalSummary?: TrialTerminalSummary;
  /** 候选座位的领土分量峰值；一帧快照都没采到时缺席（不补零）。 */
  readonly territoryPeak?: TrialTerritoryPeak;
  /** 候选座位的资源曲线摘要；一帧快照都没采到时缺席（不补零）。 */
  readonly resourceCurve?: TrialResourceCurve;
  /**
   * 候选座位的经济死亡时刻；作废场无从得知时**缺席**，`null` = 这一局没发生。
   *
   * 缺席与 `null` 不是同一件事:"没有这一栏"= 不知道，"这一栏是 null"= 知道它没发生。
   */
  readonly economyDeadAtTick?: number | null;
  /** 作废即无结论：本场 void，调用方按"无法判定"处理（重跑一次，仍作废则大声失败）。 */
  readonly fault: { readonly tick: number } | null;
  /**
   * 候选座位逐 tick 的最坏占用读数（跨全部 tick 取更坏值）。**只披露、不判罚**。
   *
   * 缺席 = 整场一条读数都没采到。早退的那些 tick 只带事件计数，所以这里可能只有 `eventCount`
   * ——那是这一场真实的采样面，不补零。
   */
  readonly peakUsage?: PeakUsageReading;
};

/**
 * 候选座位侧的观测器集合。非候选座位传 `null`：对手座位的账不记（理由见文件头注）。
 *
 * 五个观测器打包成一个参数而不是五个人参：它们总是同时为候选座位装上、同时为其他座位缺席，
 * 分散成五个可空人参只会让「哪些装上了」变成调用点要逐个人工对齐的事。
 */
type CandidateObservers = {
  readonly scoreSource: (snapshot: ScoreSourceSnapshot) => void;
  readonly actions: ReturnType<typeof createActionFactsTracker>["observeTick"];
  readonly peak: PeakUsageAccumulator;
  readonly territoryPeak: TerritoryPeakTracker;
  readonly resourceCurve: ResourceCurveTracker;
};

/**
 * 包一层记录器：tick 在 `setSnapshot` 处记（快照的 tick 与同 tick 回放行同号），
 * 触限在 `drainIntents` 的返回载荷里收（座位是包的是第几个 runner）。
 *
 * `candidate` 是可选的旁挂：它接到哪一侧**不影响读数**——四个 runner 拿到的是同一份
 * 全世界的只读快照（步 0 只建一次），而「只算本座位」的真源是各 tracker 内部的座位比较
 * （`score-source.ts` / `territory-peak.ts` / `resource-curve.ts`，各自都有对应用例）。挑候选
 * 座位那一侧挂只是因为它最省：座位被淘汰后步 0 不再给它的 runner 发快照（`step0-dispatch.ts`），
 * 而常规淘汰的那一刻它已无单位（无基地，或资源不足以再造任何兵种且无在产订单的死寂情形；
 * `step5-evaluate.ts` 的淘汰条件即此），之后不可能再有交付、占点或开销——观测到淘汰为止等于观测了整局。例外是异常轨淘汰（`exceptionTickLimit`
 * 打满）：那时单位还留着，只是收不到 intent 而采不了；这里不追那条边。
 */
const wrapWithRecorder = (
  runner: TrialRunner,
  seat: number,
  matchIndex: number,
  trips: RecordedTrip[],
  candidate: CandidateObservers | null,
): TrialRunner => {
  let tick = 0;
  return {
    setSnapshot: (snapshot) => {
      tick = snapshot.tick;
      candidate?.scoreSource(snapshot);
      // 峰值与资源曲线在这一层取：快照只在本 tick 有效（`buildSnapshot` 每 tick 重建），所以必须
      // 在交给 runner 之前读。它们与 `scoreSource` 读的是同一帧，但记的是不同的东西。
      candidate?.territoryPeak.observe(snapshot);
      candidate?.resourceCurve.observe(snapshot);
      runner.setSnapshot(snapshot);
    },
    drainIntents: () => {
      const output = runner.drainIntents();
      candidate?.actions(output.actionFacts);
      // 占用读数逐 tick 取更坏值：它是「这条轨最坏用了多少」，不是这一 tick 的瞬时值。
      // 只对候选座位挂累加器（非候选座位传 null），理由见文件头注。
      if (candidate !== null) mergePeakUsage(candidate.peak, output.peakUsage);
      for (const observation of output.observations) {
        if (observation.kind === "tripped") {
          trips.push({
            matchIndex,
            tick,
            seat: seat as RecordedTrip["seat"],
            track: observation.track,
            value: observation.value,
            limit: observation.limit,
          });
        }
      }
      return output;
    },
  };
};

/**
 * 跑完一场试跑：四个 runner 包上记录器 → `runMatch` → 交回事实、触限明细与作废故障。
 *
 * runners 下标即座位（与引擎的座位对齐约定一致）；调用方负责 runner 的创建与释放，
 * 这里只包不建、不释放。
 */
export const runTrialMatch = (options: {
  readonly runners: readonly TrialRunner[];
  readonly players: RunMatchParams["players"];
  readonly ruleset: RunMatchParams["ruleset"];
  readonly map: RunMatchParams["map"];
  readonly seed: number;
  readonly budget: RunMatchParams["budget"];
  readonly head: RunMatchParams["head"];
  readonly matchIndex: number;
  /** 候选在本场坐哪：计划给（v1 恒 0）；缺省取 v1 默认座位。 */
  readonly candidateSeat?: ReplaySeat;
}): TrialMatchOutcome => {
  const candidateSeat = options.candidateSeat ?? TRIAL_CANDIDATE_SEAT;
  const trips: RecordedTrip[] = [];
  const tracker = createScoreSourceTracker(candidateSeat);
  const actions = createActionFactsTracker(candidateSeat);
  const peak: PeakUsageAccumulator = {};
  // 权重与造价取当局规则集，与 `terminalSummaryOf` 算终局 `score` 时同一组数——
  // 两处各自取一份就会在规则集改动后默默分叉。
  const weights: TerritoryWeights = {
    baseScore: options.ruleset.baseScore,
    resourceScore: options.ruleset.resourceScore,
    unitCostDivisor: options.ruleset.unitCostDivisor,
    unitCosts: {
      worker: options.ruleset.worker.cost,
      melee: options.ruleset.melee.cost,
      ranged: options.ruleset.ranged.cost,
      cavalry: options.ruleset.cavalry.cost,
    },
  };
  const territoryPeak = createTerritoryPeakTracker(candidateSeat, weights);
  // 资源曲线只认逐 tick 采样（不补收官那一帧，理由见 `resource-curve.ts` 头注）。
  const resourceCurve = createResourceCurveTracker(candidateSeat);
  const candidate: CandidateObservers = {
    scoreSource: tracker.observe,
    actions: actions.observeTick,
    peak,
    territoryPeak,
    resourceCurve,
  };
  const outcome = runMatch({
    ruleset: options.ruleset,
    map: options.map,
    seed: options.seed,
    head: options.head,
    players: options.players,
    runners: options.runners.map((runner, seat) =>
      wrapWithRecorder(
        runner,
        seat,
        options.matchIndex,
        trips,
        seat === candidateSeat ? candidate : null,
      ),
    ),
    budget: options.budget,
    sink: { write: () => {} },
    actionEffects: { record: actions.recordEffect },
  });
  // ── 收官那一帧必须补采 ──
  //
  // `setSnapshot` 在**每 tick 开局**被调用（`step0-dispatch.ts`），交的是「这一 tick 还没结算」
  // 的局面，所以整局最后一次结算的增量不在任何一帧里。实测：top 座位峰值 150、终局 158——
  // 差的 8 分就是收官那一 tick 挣到的。不补这一帧，峰值会系统性低估，而且低估的恰好是
  // 「最后一刻扩出去的那片地」。
  //
  // 补的那一帧是 `finalState`：它是收官后的真实局面，形状与快照同源（`units` / `sites` 同名字段）。
  // 只在 `completed` 时补：`uncertain-timeout` 没有可信的终局（那是作废，不是输赢）。
  if (outcome.status === "completed") {
    territoryPeak.observe({
      tick: outcome.tickCount,
      units: outcome.finalState.units.map((unit) => ({ owner: unit.owner, type: unit.type })),
      sites: outcome.finalState.sites.map((site) => ({ owner: site.owner, kind: site.kind })),
    });
  }
  const scoreSource = tracker.reading();
  const actionFacts = actions.reading();
  const peakUsage = peakUsageOf(peak);
  const usage = peakUsage === undefined ? {} : { peakUsage };
  const territory = territoryPeak.reading();
  const territoryField = territory === undefined ? {} : { territoryPeak: territory };
  const curve = resourceCurve.reading();
  const curveField = curve === undefined ? {} : { resourceCurve: curve };
  if (outcome.status === "uncertain-timeout") {
    // 作废场没有终局，经济死亡无从得知：那一栏**缺席**，而不是 `null`（= 知道它没发生）。
    // 已采到的过程（峰值、资源曲线）照旧交回——作废让「终局」未知，不让「已经观测到的」变成未知。
    return {
      trips,
      scoreSource,
      actionFacts,
      fault: { tick: outcome.tick },
      ...usage,
      ...territoryField,
      ...curveField,
    };
  }
  return {
    trips,
    scoreSource,
    actionFacts,
    terminalSummary: terminalSummaryOf(outcome, { ...options, candidateSeat }),
    // 闩的形状由引擎保证（长度恒为四，下标即座位号）：`null` = 这一局没发生。
    economyDeadAtTick: outcome.finalState.economyDeadAtTick[candidateSeat] ?? null,
    fault: null,
    ...usage,
    ...territoryField,
    ...curveField,
  };
};
