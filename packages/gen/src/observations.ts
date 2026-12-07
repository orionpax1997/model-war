/**
 * 试跑逐场观测：旧四栏保持兼容，行动与终局事实经闭合字段和候选身份校验后回喂。
 * opt-in 每个协议 round 独立保存，最终候选才发布到无 round 的兼容路径。
 *
 * ── 反馈为什么是三层而不是逐场展开 ──
 *
 * 网格一场候选就是一整张 8 场的表（4 座位 × 2 图），逐场展开会把每场四方全套
 * 计分依据都塞进 prompt——08 实测「三场」约 3.5 千字符，照搬整张就是数十千字符。所以回喂分三层
 * （三层之前先给一行陪练池身份与一句覆盖声明）：
 *
 * 0. **陪练池身份**：本次评测对的是哪三份（角色、`role:slug`、装载来源）。这一块不是第四层，
 *    它是「跟谁打」的唯一出处（与那句覆盖声明一起站在三层之外）。
 * 1. **对差表**：按 `座位 × 地图` 聚合（网格 8 格），每格给平均名次、平均名次积分、平均领土分与
 *    第一名的分差、末位局数，并给出**与上一次评测同一格的变化**（Δ 平均名次积分 / Δ 分差）。
 *
 * 分步（agent）形态下「阶段」这个词不再存在：一次会话里的一到三次评测就是候选序，
 * 所以对照的是**上一次评测**，不是上一个阶段。渲染规则不变，只是称呼跟着词汇表走。
 *
 * 2. **逐场一行**：场次、图、候选座位、候选名次、四方领土分、结束原因；候选与该场某位对手
 *    **字节相同**时逐场加一句「本场对手与你字节相同」（确定性镜像，照跑不回避）。
 * 3. **最差三场**：只对这三场展开原有的三栏明细（行动调用数与即时错误码、独立结算效果、终局事实）。
 *
 * ── 三层里哪两层在回执里 ──
 *
 * `renderScoreSourceSummary` 是 `evaluate` 的 **stdout** 那一块:覆盖声明 + 紧凑对差表 + 逐场一行
 * (第 1、2 层)。只有第 3 层(最差三场)与尾注留在 `/workspace/.observations/<n>.md` 里,模型按需
 * 读——「某一场到底出了什么事」才需要那一层,而判这一版好坏不需要。两处共用同一批渲染件(覆盖
 * 声明、格与行序、每场的事实),所以「回执说的」与「文件说的」不会各说一个数。
 *
 * ── 各层共同守的两条口径 ──
 *
 * - **缺失不补零**：行动事实缺失/不完整、终局未知都如实写「未知」，既不算作零分也不参与排序；
 *   覆盖缺失（读数少于计划场数、行动事实的缺失与不完整）单独用一行声明说明，而且是**全网格**
 *   的账，不只最差三场。
 * - **只陈述事实**：不出现因果结论与策略建议，回喂文本里也没有「请检查 / 建议 / 应该」这类话。
 *
 * 渲染是**代码内拼接**（`prompts/` 只留给初次生成模板），文案本身不引模板文件。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTION_API_NAMES,
  ACTION_ERROR_CODES,
  OBSERVATIONS_FILE_PREFIX,
  TRIAL_OBSERVATION_JSON_SCHEMA,
  type TrialActionFacts,
  type TrialObservationLine,
  type TrialPlan,
  type TrialPlanMatch,
  type TrialPlanSeat,
  type TrialSparringRole,
  type TrialTerminalSummary,
  type TrialTerritoryPeak,
} from "@model-war/schema";

import { compileProtocolSchema } from "./protocol-schema.js";
import { parseTrialTerminalSummary } from "./terminal-summary.js";

const matchesTrialObservation = compileProtocolSchema(TRIAL_OBSERVATION_JSON_SCHEMA);

export { OBSERVATIONS_FILE_PREFIX } from "@model-war/schema";

/** round 是协议轮号，不是传输尝试或试跑调用数。 */
export const observationsPathOf = (
  root: string,
  slug: string,
  runId: string,
  round?: number,
): string =>
  join(
    root,
    "archive",
    slug,
    `${OBSERVATIONS_FILE_PREFIX}${runId}${round === undefined ? "" : `-round-${String(round)}`}.jsonl`,
  );

/**
 * 候选证据族的文件名前缀（`archive/<slug>/` 下）：`observed-<runId>-round-`。
 *
 * 单拿出来是因为**失败清理**也要认这一族：它按名字扫目录，把这一跑留下的旁挂产物删干净。
 * 另写一份 `-round-` 字面量就等于给同一族名字两个家，而认错一个字符就是一条残留。
 */
export const candidateObservationsFilePrefixOf = (runId: string): string =>
  `${OBSERVATIONS_FILE_PREFIX}${runId}-round-`;

/**
 * 候选证据族的 basename（`archive/<slug>/` 下），序号 = 步号。
 *
 * 分步形态下它就是「第几步照的那张网格」，而**不是**协议轮号：一次会话里步与轮是一回事
 * （一次模型调用 = 一步 = 一轮），但观测文件属于**候选**，候选由 `evaluate` 产生，所以序号
 * 取那次 `evaluate` 的步号。报告侧按这个名字判完整性（`-round-<step>.jsonl`），
 * 服务落盘与候选条目都从这里取，不各写一份字面量。
 */
export const candidateObservationsFileOf = (runId: string, step: number): string =>
  `${candidateObservationsFilePrefixOf(runId)}${String(step)}.jsonl`;

/**
 * 字段形状已由共享 JSON Schema 验证；这里只校验当前候选与跨字段关系。
 *
 * 期望的种子与候选座位由**计划**给（`plan.matches[matchIndex]`），不由常量表给：网格里
 * matchIndex ↔ 种子/座位是计划里的函数，不再是「下标即种子 / 候选恒 0 号位」。
 */
const validateActionIdentity = (
  facts: TrialActionFacts,
  match: TrialPlanMatch,
  scriptSha256: string,
): void => {
  if (
    facts.scriptSha256 !== scriptSha256 ||
    facts.seed !== match.seed ||
    facts.seat !== match.candidateSeat ||
    ACTION_API_NAMES.some((name) => {
      const totalErrors = ACTION_ERROR_CODES.reduce(
        (sum, code) => sum + facts.errors[name][code],
        0,
      );
      return (
        !Number.isSafeInteger(totalErrors) ||
        totalErrors > facts.calls[name] ||
        (facts.observedTicks === 0 && facts.calls[name] > 0)
      );
    })
  ) {
    throw new Error("行动事实协议或候选归属违约");
  }
};

/**
 * 计划里的一场；`matchIndex` 不在计划里即协议违约（不许出现的场次）。
 *
 * 观测行不带地图（行形状与版本不变），地图身份由旁挂的 `.grid.json` 与计划对账。
 * `where` 只进错误信息（文件名或「反馈渲染」），不影响判据。
 */
const matchOf = (plan: TrialPlan, matchIndex: number, where: string): TrialPlanMatch => {
  const match = plan.matches.find((candidate) => candidate.matchIndex === matchIndex);
  if (match === undefined) throw new Error(`试跑观测协议违约（计划里没有这一场）：${where}`);
  return match;
};

/** 缺文件非致命；损坏、非法载荷、候选错配大声失败，不能变成策略反馈。 */
export const readTrialObservations = (
  path: string,
  scriptSha256: string,
  plan: TrialPlan,
): readonly TrialObservationLine[] | undefined => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  }
  const matchIndexes = new Set<number>();
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (!matchesTrialObservation(parsed)) {
        throw new Error(`试跑观测协议违约（行动事实协议）：${path}`);
      }
      // 共享 Schema 校验后恢复类型；跨行与业务关系仍在这里检查。
      const reading = parsed as TrialObservationLine;
      const { matchIndex, delivered, captures, noScoreSource, actionFacts } = reading;
      const match = matchOf(plan, matchIndex, path);
      const terminalSummary =
        reading.terminalSummary === undefined
          ? undefined
          : parseTrialTerminalSummary(reading.terminalSummary, plan, match);
      if (
        terminalSummary === null ||
        (terminalSummary !== undefined &&
          actionFacts !== undefined &&
          terminalSummary.seed !== actionFacts.seed)
      ) {
        throw new Error(`试跑观测协议违约（终局事实协议）：${path}`);
      }
      if (
        !Number.isSafeInteger(matchIndex) ||
        matchIndexes.has(matchIndex) ||
        !Number.isSafeInteger(delivered) ||
        !Number.isSafeInteger(captures) ||
        noScoreSource !== (delivered === 0 && captures === 0)
      ) {
        throw new Error(`试跑观测协议违约：${path}`);
      }
      matchIndexes.add(matchIndex);
      if (actionFacts !== undefined) validateActionIdentity(actionFacts, match, scriptSha256);
      // 峰值也走白名单逐键抄写:少抄一栏就是「写得出、读不回」——落盘里有、
      // 回执与观测文件却看不见,而校验不会报错(那一栏只是不在输出里)。
      const peak = reading.territoryPeak;
      const curve = reading.resourceCurve;
      return {
        matchIndex,
        delivered,
        captures,
        noScoreSource,
        ...(actionFacts === undefined ? {} : { actionFacts }),
        ...(terminalSummary === undefined ? {} : { terminalSummary }),
        ...(peak === undefined
          ? {}
          : {
              territoryPeak: {
                bases: peak.bases,
                resources: peak.resources,
                baseGain: peak.baseGain,
                resourceGain: peak.resourceGain,
                units: peak.units,
                territoryScore: peak.territoryScore,
                tick: peak.tick,
              },
            }),
        // 资源曲线与经济死亡同一条纪律：不逐键抄回去就会「写得出、读不回」。
        ...(curve === undefined
          ? {}
          : {
              resourceCurve: {
                min: curve.min,
                max: curve.max,
                longestStagnationTicks: curve.longestStagnationTicks,
                observedTicks: curve.observedTicks,
              },
            }),
        ...(reading.economyDeadAtTick === undefined
          ? {}
          : { economyDeadAtTick: reading.economyDeadAtTick }),
      };
    });
};

/**
 * 网格证据的完整性：计划里的哪些场次缺一行或**缺终局摘要**。
 *
 * 空数组 = 整张网格齐了。两个消费端共用这一条判据：本轮刚跑完的证据，与**复用**更早阶段
 * 的那份证据（复用不是不校验的借口：字节守卫、计划一致性、观测完整性照旧）。
 * 不把缺场当成零分——少一场就拒绝，不缩分母、不补零。
 */
export const missingTrialGridMatches = (
  readings: readonly TrialObservationLine[],
  plan: TrialPlan,
): readonly number[] =>
  plan.matches
    .filter(
      (match) =>
        !readings.some(
          (reading) =>
            reading.matchIndex === match.matchIndex && reading.terminalSummary !== undefined,
        ),
    )
    .map((match) => match.matchIndex);

const renderActions = (reading: TrialObservationLine | undefined): string => {
  const facts = reading?.actionFacts;
  if (facts === undefined) return "  行动事实缺失，未将缺失解释为零。";
  if (!facts.complete) {
    return `  行动事实不完整（已观测 tick=${String(facts.observedTicks)}，缺失 tick=${String(facts.missingTicks)}），不报告行动计数。`;
  }
  return (
    `  行动事实：seed=${String(facts.seed)}，候选座位=${String(facts.seat)}，已观测 tick=${String(facts.observedTicks)}。\n` +
    ACTION_API_NAMES.map((name) => {
      const errors = ACTION_ERROR_CODES.filter((code) => facts.errors[name][code] > 0)
        .map((code) => `${code}=${String(facts.errors[name][code])}`)
        .join("，");
      return `  ${name}：调用=${String(facts.calls[name])}；即时错误返回：${errors || "无"}。`;
    }).join("\n") +
    `\n  独立结算事实：movedSteps=${String(facts.effects.movedSteps)}，harvestedAmount=${String(facts.effects.harvestedAmount)}，deliveredAmount=${String(facts.effects.deliveredAmount)}，captureEvents=${String(facts.effects.captureEvents)}，productionOrdersStarted=${String(facts.effects.productionOrdersStarted)}。`
  );
};

/** 终局未知（含没有读数、摘要非法、与行动身份错配）一律走这一句；不把缺失写成零。 */
const renderTerminal = (summary: TrialTerminalSummary | null): string => {
  if (summary === null) return "  终局成绩未知（缺少有效终局事实），未将缺失解释为零。";
  return (
    `  终局事实：seed=${String(summary.seed)}，已执行 tick=${String(summary.tick)}，结束原因=${summary.reason}。\n` +
    `  计分权重：基地=${String(summary.weights.baseScore)}，资源点=${String(summary.weights.resourceScore)}，单位造价除数=${String(summary.weights.unitCostDivisor)}；单位造价：worker=${String(summary.unitCosts.worker)}，melee=${String(summary.unitCosts.melee)}，ranged=${String(summary.unitCosts.ranged)}，cavalry=${String(summary.unitCosts.cavalry)}；名次积分表=${summary.rankPoints.map(String).join(" / ")}。\n` +
    summary.players
      .map(
        (player) =>
          `  座位=${String(player.seat)}，身份=${player.player}，控制基地=${String(player.controlledBases)}，控制资源点=${String(player.controlledResources)}，存活单位：worker=${String(player.survivingUnits.worker)}，melee=${String(player.survivingUnits.melee)}，ranged=${String(player.survivingUnits.ranged)}，cavalry=${String(player.survivingUnits.cavalry)}；存活单位总造价=${String(player.survivingUnitCost)}，基地分=${String(player.score.bases)}，资源点分=${String(player.score.resources)}，单位分=${String(player.score.units)}，领土分=${String(player.territoryScore)}，名次=${String(player.rank)}，名次积分=${String(player.rankPoints)}，存活=${String(player.alive)}，淘汰 tick=${player.eliminatedAtTick === null ? "无" : String(player.eliminatedAtTick)}。`,
      )
      .join("\n")
  );
};

/** 一场的四方可比事实；终局未知时全部字段不存在（不补零，也不参与排序）。 */
/** 领土分拆解：基地分、资源分、单位分。三者在终局读数里相加即 `territory`。 */
type TerritoryParts = {
  readonly bases: number;
  readonly resources: number;
  readonly units: number;
};

/**
 * 峰值的聚合。
 *
 * `average*` 是逐场峰值再跨场平均（「平均每场最高摸到几个基地」）；
 * `best*` 是这几次评测里**单场最高**的那一次（「有一次摸到了 5 个基地」）。
 * 两个数回答不同的问题：前者看稳定性、后者看上限，所以都给。
 */
type TerritoryPeaks = {
  readonly average: TerritoryParts & {
    readonly territoryScore: number;
    readonly baseGain: number;
    readonly resourceGain: number;
  };
  readonly best: TerritoryParts & {
    readonly territoryScore: number;
    readonly tick: number;
    readonly baseGain: number;
    readonly resourceGain: number;
  };
};

type ObservedMatch = {
  readonly kind: "observed";
  readonly match: TrialPlanMatch;
  readonly reading: TrialObservationLine | undefined;
  readonly summary: TrialTerminalSummary;
  /** 四方领土分，按座位 0..3。 */
  readonly territories: readonly number[];
  readonly rank: number;
  readonly points: number;
  readonly territory: number;
  /** 领土分的三个分量（与 `summary.players[candidate].score` 同口径，已乘 `weights`）。 */
  readonly parts: TerritoryParts;
  /** 本场候选座位的领土分量峰值；读数里没有这一栏时缺席。 */
  readonly peak: TrialTerritoryPeak | undefined;
  /** 第一名的领土分（分差的被减数）。 */
  readonly firstTerritory: number;
  /** 本场四方里排在最后（名次等于最大名次，含并列末位；四方全并列时不算末位）。 */
  readonly last: boolean;
};

type UnknownMatch = {
  readonly kind: "unknown";
  readonly match: TrialPlanMatch;
  readonly reading: TrialObservationLine | undefined;
};

type MatchFacts = ObservedMatch | UnknownMatch;

/**
 * 终局摘要：非法、缺失、与行动事实不同种子都归为 `null`（未知）。
 *
 * 与读入端同一套校验（`parseTrialTerminalSummary`），所以**渲染不会因摘要损坏而崩**，
 * 也不会把不可信的数字展示成成绩。
 */
const summaryOf = (reading: TrialObservationLine, plan: TrialPlan): TrialTerminalSummary | null => {
  const summary = parseTrialTerminalSummary(
    reading.terminalSummary,
    plan,
    matchOf(plan, reading.matchIndex, "反馈渲染"),
  );
  if (summary === null) return null;
  if (reading.actionFacts !== undefined && summary.seed !== reading.actionFacts.seed) return null;
  return summary;
};

/**
 * 第一名的领土分（分差的被减数）：**名次为 1** 的那一方，不是「领土分最高的那一方」——
 * 名次是先按存活分层再按领土分排的，异常淘汰方可能留下高单位分却不占第一名。
 * 并列第一的领土分本已相同；名次校验保证至少有一个 rank 1，为空时退回全体最高值。
 */
const firstTerritoryOf = (summary: TrialTerminalSummary): number => {
  const first = summary.players.filter((player) => player.rank === 1);
  const basis = first.length === 0 ? summary.players : first;
  return Math.max(...basis.map((player) => player.territoryScore));
};

/**
 * 逐场事实按**计划场序**铺开（输入读数的顺序不影响输出）：计划之外的场次是协议违约，直接抛。
 */
const factsOf = (
  plan: TrialPlan,
  readings: readonly TrialObservationLine[],
): readonly MatchFacts[] => {
  const byIndex = new Map<number, TrialObservationLine>();
  for (const reading of readings) {
    matchOf(plan, reading.matchIndex, "反馈渲染");
    byIndex.set(reading.matchIndex, reading);
  }
  return plan.matches.map((match): MatchFacts => {
    const reading = byIndex.get(match.matchIndex);
    const summary = reading === undefined ? null : summaryOf(reading, plan);
    if (reading === undefined || summary === null) return { kind: "unknown", match, reading };
    const candidate = summary.players[match.candidateSeat];
    const worstRank = Math.max(...summary.players.map((player) => player.rank));
    return {
      kind: "observed",
      match,
      reading,
      summary,
      territories: summary.players.map((player) => player.territoryScore),
      rank: candidate.rank,
      points: candidate.rankPoints,
      territory: candidate.territoryScore,
      parts: {
        bases: candidate.score.bases,
        resources: candidate.score.resources,
        units: candidate.score.units,
      },
      peak: reading.territoryPeak,
      firstTerritory: firstTerritoryOf(summary),
      // 四方全并列时既是第一也是最后，写进末位会自相矛盾，所以那一局不算末位。
      last: candidate.rank === worstRank && worstRank > 1,
    };
  });
};

/** 两位小数前先抹掉浮点噪声（负数用 ASCII 减号，模型侧的文本不引入排版字符）。 */
const number2 = (value: number): string => (Math.abs(value) < 0.005 ? 0 : value).toFixed(2);

/** 带符号的变化量；四舍五入后为零的变化写成 `+0.00`，不写 `-0.00`（也不写两个减号）。 */
const signed2 = (value: number): string =>
  Math.abs(value) < 0.005 || value > 0 ? `+${number2(value)}` : number2(value);

const averageOf = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/** 一格（座位 × 地图）的聚合；`known === 0` 时数值字段不被渲染。 */
type CellAverage = {
  readonly total: number;
  readonly known: number;
  readonly rank: number;
  readonly points: number;
  readonly territory: number;
  /** 三个分量的均值（每场先取该场分量、再跨场平均）。 */
  readonly parts: TerritoryParts;
  /** 峰值的均值与最大局内峰值；一件读数都没有时缺席。 */
  readonly peaks?: TerritoryPeaks;
  readonly first: number;
  readonly gap: number;
  readonly lastPlace: number;
};

/**
 * 逐场峰值的聚合：均值看稳定性、单场最高看上限。
 *
 * 三栏各自独立取最大（理由见 `TrialTerritoryPeak` 的头注），所以 `best.tick` 是
 * **`territoryScore` 峰值**那一刻，不一定也是 `bases` 或 `units` 峰值的那一刻。
 */
const peaksOf = (known: readonly ObservedMatch[]): TerritoryPeaks | undefined => {
  const peaks = known.flatMap((match) => (match.peak === undefined ? [] : [match.peak]));
  if (peaks.length === 0) return undefined;
  return {
    average: {
      bases: averageOf(peaks.map((peak) => peak.bases)),
      resources: averageOf(peaks.map((peak) => peak.resources)),
      units: averageOf(peaks.map((peak) => peak.units)),
      territoryScore: averageOf(peaks.map((peak) => peak.territoryScore)),
      baseGain: averageOf(peaks.map((peak) => peak.baseGain)),
      resourceGain: averageOf(peaks.map((peak) => peak.resourceGain)),
    },
    // 单场最高：同分取 tick 更小的那个（更早到峰值的那一次），让读数确定。
    best: peaks.reduce((best, peak) =>
      peak.territoryScore > best.territoryScore ||
      (peak.territoryScore === best.territoryScore && peak.tick < best.tick)
        ? peak
        : best,
    ),
  };
};

const averageOfCell = (matches: readonly MatchFacts[]): CellAverage => {
  const known = matches.filter((match): match is ObservedMatch => match.kind === "observed");
  const empty = known.length === 0;
  const peaks = peaksOf(known);
  return {
    total: matches.length,
    known: known.length,
    rank: empty ? 0 : averageOf(known.map((match) => match.rank)),
    points: empty ? 0 : averageOf(known.map((match) => match.points)),
    territory: empty ? 0 : averageOf(known.map((match) => match.territory)),
    parts: {
      bases: empty ? 0 : averageOf(known.map((match) => match.parts.bases)),
      resources: empty ? 0 : averageOf(known.map((match) => match.parts.resources)),
      units: empty ? 0 : averageOf(known.map((match) => match.parts.units)),
    },
    ...(peaks === undefined ? {} : { peaks }),
    first: empty ? 0 : averageOf(known.map((match) => match.firstTerritory)),
    // 分差按「第一名 − 候选」逐场算再平均，与「先平均再相减」等价（同一批局）。
    gap: empty ? 0 : averageOf(known.map((match) => match.firstTerritory - match.territory)),
    lastPlace: known.filter((match) => match.last).length,
  };
};

/** 与上一次评测同一格的变化：没有上一次、或任一侧该格终局未知时明确说出来。 */
const changeOf = (current: CellAverage, previous: CellAverage | undefined): string => {
  const head = "与上一次评测同一格：";
  if (previous === undefined) return `${head}无上一次评测。`;
  if (current.known === 0) return `${head}本次评测该格终局未知，不给变化。`;
  if (previous.known === 0) return `${head}上一次评测该格终局未知，不给变化。`;
  return `${head}Δ平均名次积分 ${signed2(current.points - previous.points)}，Δ分差 ${signed2(current.gap - previous.gap)}。`;
};

/**
 * 一格：计划里实际出现的一个 `座位 × 地图` 组合，以及它的聚合与「上一次同一格」的聚合。
 *
 * 抽出来是因为**两处**要铺同一批格、同一行序（观测文件的散文对差表与回执的紧凑表）。两处各写
 * 一份行序迟早会分叉，而分叉的表现是「回执第 3 行与文件第 3 行不是同一格」——读者没有任何
 * 办法看出这件事。所以行序与聚合只住在这里。
 */
type DiffCell = {
  readonly seat: TrialPlanSeat;
  readonly map: string;
  readonly cell: CellAverage;
  readonly earlier: CellAverage | undefined;
};

/** 计划里实际出现的格，行序先座位后地图（缩小网格时按计划里实际出现的格，不凭空补齐）。 */
const diffCellsOf = (
  plan: TrialPlan,
  facts: readonly MatchFacts[],
  previous: readonly MatchFacts[] | undefined,
): readonly DiffCell[] => {
  const mapOrder = [
    ...new Set([...plan.maps.map((map) => map.name), ...plan.matches.map((match) => match.map)]),
  ];
  const cells: DiffCell[] = [];
  for (const seat of SEATS) {
    for (const map of mapOrder) {
      const matches = facts.filter(
        (fact) => fact.match.candidateSeat === seat && fact.match.map === map,
      );
      if (matches.length === 0) continue;
      const earlier =
        previous === undefined
          ? undefined
          : averageOfCell(
              previous.filter(
                (fact) => fact.match.candidateSeat === seat && fact.match.map === map,
              ),
            );
      cells.push({ seat, map, cell: averageOfCell(matches), earlier });
    }
  }
  return cells;
};

/**
 * 第一层：对差表。行 = 计划里实际出现的 `座位 × 地图` 格（网格 4 × 2 = 8 行），
 * 行序先座位后地图；缩小网格时按计划里实际出现的格。
 *
 * 括注里只留「聚合口径」四个字:Δ / 分差 / 末位三栏怎么读搬进 `FEEDBACK_TRAILER`(那是这份文件的
 * 尾注)。同一句解释在这里与回执里各放一份,是两处都要每轮重付的字节。
 */
/**
 * 一格的领土分拆解 + 峰值：**这是「为什么是这个领土分」的唯一现身处**。
 *
 * ── 为什么值得每格两行 ──
 *
 * 回执只给「平均领土分 41.2」时，模型读不出自己缺哪一块：41.2 可能是四个基地撑起来的、
 * 也可能是躺着攒了一队兵。两者的下一版改法相反（继续推进占点 vs 保兵），而总分对它们
 * 一视同仁。把三项摊开，模型能直接看到「基地 0.00」这一格，那就是「你一个基地都没占过」。
 *
 * ── 为什么峰值必须跟终局一起给 ──
 *
 * 淘汰时名下点位全部回归中立，于是已淘汰者的终局领土分恒为 0。只要看终局，「一个点没占到」
 * 与「占到 5 个点、后来被打光」长得一模一样，而这两件事的下一版改法完全不同。峰值那一行把
 * 它们分开：`峰值 基地 3 / 资源 5` 配 `终局 基地 0` 就是「占到过、守不住」。
 *
 * ── 括号里的 `均` 与 `最高` 为什么不合成一个数 ──
 *
 * 「平均每场最高摸到 1.2 个基地」说的是稳定性，「单场最高摸到 3 个」说的是上限。一个每场都摸
 * 1 个和一场摸 3 个其余 0 个，均值可能一样而前景完全不同，所以两个都给。
 */
const territoryBreakdownOf = (cell: CellAverage): string => {
  const average = (value: number): string => number2(value);
  const parts =
    `      终局 基地 ${average(cell.parts.bases)} · 资源 ${average(cell.parts.resources)}` +
    ` · 单位 ${average(cell.parts.units)}`;
  if (cell.peaks === undefined) {
    // 没有峰值栏 = 这批读数来自还没写峰值的那一版（旧观测文件）。明说，不假装是 0。
    return `${parts}（这批读数没有峰值栏，未将缺失解释为零）`;
  }
  const { average: mean, best } = cell.peaks;
  // 「峰值 → 终局」两格是这一段的判读落点：只看终局时「一个点没占到」与「占到又丢光」都是 0，
  // 而它们靠这一对数字分开（净增为 0 是前者，净增 >0 是后者）。
  const lost = Math.max(0, mean.territoryScore - cell.territory);
  // 净增排在毛值之前:它才是「这一版自己挣到的」,毛值里那几个点是开局白送的。
  return (
    `${parts}\n` +
    `      峰值净增 基地 +${average(mean.baseGain)} · 资源 +${average(mean.resourceGain)}（均，已扣开局自带的 1/1）；` +
    `毛值最高 基地 ${String(best.bases)} · 资源 ${String(best.resources)}` +
    ` · 单位 ${String(best.units)} · 领土分 ${String(best.territoryScore)} @第 ${String(best.tick)} tick；` +
    `峰值领土 ${average(mean.territoryScore)} → 终局 ${average(cell.territory)}（丢掉 ${average(lost)}）`
  );
};

const renderDiffTable = (
  plan: TrialPlan,
  facts: readonly MatchFacts[],
  previous: readonly MatchFacts[] | undefined,
): string => {
  const rows = diffCellsOf(plan, facts, previous).map(({ seat, map, cell, earlier }) => {
    const coverage =
      cell.known === cell.total
        ? ""
        : `（终局已知 ${String(cell.known)}/${String(cell.total)} 局）`;
    const body =
      cell.known === 0
        ? "终局未知，未将缺失解释为零，不报告平均名次与平均领土分"
        : `平均名次 ${number2(cell.rank)}，平均名次积分 ${number2(cell.points)}，平均领土分 ${number2(cell.territory)}（第一名 ${number2(cell.first)}，分差 ${number2(cell.gap)}），末位 ${String(cell.lastPlace)} 局${coverage}`;
    return [
      `  座位${String(seat)} / ${map}：${String(cell.total)} 局，${body}；${changeOf(cell, earlier)}`,
      ...(cell.known === 0 ? [] : [territoryBreakdownOf(cell)]),
    ].join("\n");
  });
  return [`${sectionHead(FEEDBACK_SECTIONS.diff)}（座位 × 地图聚合）`, ...rows].join("\n");
};

/** 陪练角色的中文讲法（与 `docs/gdd.md` 的排行榜口径一致；`benchmark` 只出现在 v1 计划里）。 */
const ROLE_LABELS = {
  benchmark: "基准",
  top: "榜首",
  upper: "次强",
  lower: "次弱",
  last: "末位",
} as const satisfies Readonly<Record<TrialSparringRole, string>>;

/**
 * 陪练池：本次评测的对手是什么身份、从哪份存档装载。
 *
 * 只读计划里已有的 `role` / `id` / `source`，不把身份在反馈里另存一份——于是这一段能直接从
 * 计划重建（反馈文本可从观测与计划复现）。四份是钉死的，每场坐其中三份；哪一份轮空由逐场
 * 的座位表说，所以这里不说「每场都在座」。
 */
const renderSparringPool = (plan: TrialPlan): string => {
  const rows = plan.scripts.map(
    (script) => `  ${ROLE_LABELS[script.role]} ${script.id} ← ${script.source}`,
  );
  return [
    "陪练池（四份钉死的对手，每场三份在座，轮空哪一份见座位表）：",
    ...rows,
    "  陪练都是钉死摘要的冻结存档：同名候选（给这个模型自己生成时）是另一份字节，不是这一场里的你。",
  ].join("\n");
};

/**
 * 与候选**字节相同**的对手 id：候选就是那一位的镜像，那些场次照跑（确定性镜像，不回避）。
 *
 * 候选自己的编译产物摘要不进计划（候选的身份是字节），所以由调用方给；给不出就不标注——
 * 不猜、不拿「看起来一样」当字节相同。
 */
const mirroredScriptIds = (
  plan: TrialPlan,
  candidateScriptSha256: string | undefined,
): ReadonlySet<string> =>
  candidateScriptSha256 === undefined
    ? new Set()
    : new Set(
        plan.scripts
          .filter((script) => script.scriptSha256 === candidateScriptSha256)
          .map((script) => script.id),
      );

/**
 * 第二层：逐场一行。列序在表头写死，行里只放值。终局未知的场次三列都写「未知」，
 * 不把缺失写成 0 分或 0 名，也不猜结束原因。
 *
 * 候选与该场某位对手字节相同时逐场加一句「本场对手与你字节相同」：镜像局是确定性重演，
 * 照跑不回避，但读者必须能在**这一场**上认出来，而不是自己去对摘要。
 */
const renderMatchList = (
  plan: TrialPlan,
  facts: readonly MatchFacts[],
  mirrored: ReadonlySet<string>,
): string => {
  const rows = facts.map((fact) => {
    const line = matchLineOf(fact, mirrored);
    const mirror = line.mirrored ? "｜本场对手与你字节相同" : "";
    return `  ${line.index} | ${line.map} | ${line.seat} | ${line.rank} | ${line.territories} | ${line.reason}${mirror}`;
  });
  return [
    `${sectionHead(FEEDBACK_SECTIONS.matches)}（列序：场次 | 图 | 候选座位 | 候选名次 | 四方领土分（按座位 0..3） | 结束原因；「本场对手与你字节相同」= 候选编译产物与该场某位对手的脚本摘要相同，镜像局照跑）`,
    ...rows,
  ].join("\n");
};

/**
 * 逐场一行的**值**（不带观测文件那一节的排版）:两处渲染共用它。
 *
 * 观测文件那一节是「列序在表头写死、行里只放值」的 `a | b | c` 形状(给要逐场核对的人读);
 * 回执那一行是紧凑的 `#00 map s0 4位 0/165/0/0 victory`(给「这一版打成什么样」的判读)。
 * 两种排版,同一批事实——所以事实只从这里出,不各拼一份。
 *
 * 终局未知的场次三格都写「未知」,不把缺失写成 0 分或 0 名。
 */
type MatchLine = {
  readonly index: string;
  readonly map: string;
  readonly seat: string;
  readonly rank: string;
  readonly territories: string;
  readonly reason: string;
  /** 候选与该场某位对手字节相同(镜像局照跑,但读者必须能在**这一场**上认出来)。 */
  readonly mirrored: boolean;
};

const matchLineOf = (fact: MatchFacts, mirrored: ReadonlySet<string>): MatchLine => ({
  index: `#${String(fact.match.matchIndex).padStart(2, "0")}`,
  map: fact.match.map,
  seat: `座位${String(fact.match.candidateSeat)}`,
  rank: fact.kind === "observed" ? String(fact.rank) : "未知",
  territories: fact.kind === "observed" ? fact.territories.join("/") : "未知",
  reason: fact.kind === "observed" ? fact.summary.reason : "未知",
  mirrored: fact.match.seats.some((id) => mirrored.has(id)),
});

/**
 * 回执里的**逐场一行**(紧凑):
 *
 * ```
 * 逐场 #00 corridor-split s0 4位 0/165/0/0 victory
 * ```
 *
 * 它不带观测文件那一节的两百字列序表头:回执的读者已经在上面看过表头(座位 / 名次 / 领土 / …),
 * 这里只是把一局压成一行。带镜像标注那一局在行末加一格,与文件那边同义。
 *
 * 体量与「多给 8 行逐场」的取舍:一行约 40 字符,八行三百多;省下来的那部分是散文(旧回执 1,389
 * ~1,543 字符里六成是重复的字段名)。
 */
const renderMatchLines = (facts: readonly MatchFacts[], mirrored: ReadonlySet<string>): string =>
  facts
    .map((fact) => {
      const line = matchLineOf(fact, mirrored);
      const mirror = line.mirrored ? "｜本场对手与你字节相同" : "";
      return `逐场 ${line.index} ${line.map} s${line.seat.slice("座位".length)} ${line.rank}位 ${line.territories} ${line.reason}${mirror}`;
    })
    .join("\n");

/**
 * 回执里的**紧凑对差表**:表头只写一次,数据行只放值。
 *
 * ── 为什么这一块要单独写一份,而不是复用观测文件那一版 ──
 *
 * 文件那一版是**散文**(`座位0 / corridor-split：1 局，平均名次 1.00，平均名次积分 3.00，…`)
 * ——它给「要判读某一格」的人读,每格三次重复字段名。回执每一轮都要重付,所以这里按列排:
 * 表头一行、八行数据,一行一格。两版共用 `diffCellsOf`(格与行序)与 `averageOfCell`(数),
 * 只有排版不同——所以它们不会各说一个数。
 *
 * Δ积分那一列:第一次评测没有对照物 → 写 `—`(不是 0,也不是空)。那三栏的口径不在这里:
 * 它的家在 `FEEDBACK_TRAILER`(观测文件的尾注),回执里一个字不留。
 *
 * 列宽与列名。表头与数据行**从同一份列规格生成**——手写一行表头再手写一遍 `padStart`
 * 是同一件事的两个家,而它们分叉的表现是「值掉在列名的缝里」,读者不会报警,只会读错列。
 */
const RECEIPT_COLUMNS = ["名次", "积分", "领土", "第一", "分差", "末位", "Δ积分"] as const;
const RECEIPT_NAME_WIDTH = 18;
const RECEIPT_COLUMN_WIDTH = 6;
/**
 * 列与列之间的分隔:一格空格。
 *
 * 这不是排版洁癖的一格:这一块每一轮都要重付,而七列两格空格会多出一百多个字节(八行数据乘上
 * 去),抵得上一整行逐场。列宽固定 6,一格空格已经够把两列分开。
 */
const RECEIPT_COLUMN_GAP = " ";

/**
 * 一格文本的**显示宽度**:CJK 与全角字符占两格,其余占一格。
 *
 * `padEnd` 数的是 UTF-16 码元,所以列名("名次")与数据("1.00")按同一份宽度排会对歪——表头与
 * 数字列差半格、读起来像两套列。这张表是给模型读的判决依据,列对不上就是读错列的开始,所以按
 * 显示宽度排,不用 `padEnd` 省事。
 */
const WIDE_CODE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x20000, 0x3fffd],
];

const displayWidthOf = (text: string): number => {
  let width = 0;
  // `for … of` 而不是 `[...text]`:字符串的迭代同样是按码点走的,但不触发 `no-misused-spread`
  // ——那条判据的本意是「别把字符串摊成数组」,而这里要的正是码点。
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    width += WIDE_CODE_RANGES.some(([low, high]) => code >= low && code <= high) ? 2 : 1;
  }
  return width;
};

/** 按显示宽度补空格:左对齐(名字列)与右对齐(数字列)两种。 */
const paddedTo = (text: string, width: number, side: "start" | "end"): string => {
  const padding = " ".repeat(Math.max(0, width - displayWidthOf(text)));
  return side === "end" ? `${text}${padding}` : `${padding}${text}`;
};

const receiptRow = (name: string, values: readonly string[]): string =>
  `  ${paddedTo(name, RECEIPT_NAME_WIDTH, "end")}` +
  values.map((value) => paddedTo(value, RECEIPT_COLUMN_WIDTH, "start")).join(RECEIPT_COLUMN_GAP);

const TABLE_HEAD = receiptRow("座位/图", RECEIPT_COLUMNS);

const renderReceiptTable = (
  plan: TrialPlan,
  facts: readonly MatchFacts[],
  previous: readonly MatchFacts[] | undefined,
): string => {
  const cells = diffCellsOf(plan, facts, previous);
  const rows = cells.map(({ seat, map, cell, earlier }) => {
    // 该格终局全未知:数值一格不编,只报事实(不补零、不参与排序)。
    const values =
      cell.known === 0
        ? ["—", "—", "—", "—", "—", "—"]
        : [
            number2(cell.rank),
            number2(cell.points),
            number2(cell.territory),
            number2(cell.first),
            number2(cell.gap),
            String(cell.lastPlace),
          ];
    const delta =
      earlier === undefined || cell.known === 0 || earlier.known === 0
        ? "—"
        : signed2(cell.points - earlier.points);
    return receiptRow(`${String(seat)}/${map}`, [...values, delta]);
  });
  return [TABLE_HEAD, ...rows, territorySummaryOf(cells)].filter((line) => line !== "").join("\n");
};

/**
 * 回执表下那一行**领土拆解与峰值**:整张网格跨格平均,不是逐格再摊一遍。
 *
 * ── 为什么不逐格加两行 ──
 *
 * 逐格版在观测文件里(`territoryBreakdownOf`):那份文件是给「要判读某一格」的人读的,一格两行
 * 不心疼。回执每一轮都要重付,八格各加两行就是十六行——比整张表还长。
 *
 * 所以回执只给**一行全局**:这一版整体上占了多少、峰值摸到多少。要逐格时去观测文件,那条路
 * 上面已经说了。
 *
 * ── 净增为什么排在最前 ──
 *
 * 每方开局自带 1 基地 + 1 资源点(地图 `initialOwner`),毛值恒从 1 起步。一个站着不动的脚本
 * 毛值也是「基地 1」,所以先给净增:它才是这一版自己挣到的。毛值随后给,回答的是「局面」。
 */
const territorySummaryOf = (cells: readonly { readonly cell: CellAverage }[]): string => {
  const known = cells.filter(({ cell }) => cell.known > 0);
  if (known.length === 0) return "";
  const mean = (pick: (cell: CellAverage) => number): number =>
    averageOf(known.map(({ cell }) => pick(cell)));
  const peaks = known.flatMap((entry) => {
    const value = entry.cell.peaks;
    return value === undefined ? [] : [{ peaks: value }];
  });
  const parts =
    `  领土拆解(跨格均) 基地 ${number2(mean((cell) => cell.parts.bases))}` +
    ` · 资源 ${number2(mean((cell) => cell.parts.resources))}` +
    ` · 单位 ${number2(mean((cell) => cell.parts.units))}`;
  if (peaks.length === 0) {
    // 旧观测文件没有峰值栏。明说,不把缺失解释为零。
    return `${parts}（这批读数没有峰值栏,未将缺失解释为零）`;
  }
  const gain = (pick: (peak: TerritoryPeaks["average"]) => number): number =>
    averageOf(peaks.map((entry) => pick(entry.peaks.average)));
  // 峰值领土 → 终局领土。**这一格是「守不住」的唯一现身读法**：淘汰时名下点位全部回归中立，
  // 所以只看终局，「一个点没占到」与「占到又丢光」同形（都是 0）。两者靠净增那一栏分开：
  // 净增 +0 且丢掉 >0 = 从没占到过（丢掉的是开局白送的基线）；净增 >0 且丢掉 >0 = 占到过。
  const peakTerritory = number2(gain((peak) => peak.territoryScore));
  const terminalTerritory = number2(mean((cell) => cell.territory));
  // 终局高于峰值在补采收官帧之后不该出现；真出现了也不印负数（那会读成「倒着长」）。
  const lost = number2(
    Math.max(0, gain((peak) => peak.territoryScore) - mean((cell) => cell.territory)),
  );
  // `+` 与两位小数并用:净增是「比开局多几个」,正号让「0 与 1 的区别」一眼可见。
  return (
    `${parts}\n` +
    `  峰值净增(已扣开局自带 1/1) 基地 +${number2(gain((peak) => peak.baseGain))}` +
    ` · 资源 +${number2(gain((peak) => peak.resourceGain))}\n` +
    `  峰值领土 ${peakTerritory} → 终局 ${terminalTerritory}（丢掉 ${lost}）`
  );
};

/**
 * 最差三场的排序（确定且与输入顺序无关）：
 *
 * 1. 候选名次积分**升序**（分低者更差）；
 * 2. 再按候选领土分**升序**（积分相同时领土分低者更差）；
 * 3. 再按 `matchIndex` **升序**（前两键相同时靠场次定序，保证总序唯一）。
 *
 * 终局未知的场次**不进排序**（既不算作零分，也不占三席），若三席没满则按场次序把它们排进来
 * 展开——它们的缺失本身也是要看的事实。
 */
const worstMatches = (facts: readonly MatchFacts[]): readonly MatchFacts[] => {
  const ranked = facts
    .filter((fact): fact is ObservedMatch => fact.kind === "observed")
    .sort(
      (left, right) =>
        left.points - right.points ||
        left.territory - right.territory ||
        left.match.matchIndex - right.match.matchIndex,
    );
  const unknown = facts
    .filter((fact) => fact.kind === "unknown" && fact.reading !== undefined)
    .sort((left, right) => left.match.matchIndex - right.match.matchIndex);
  return [...ranked, ...unknown].slice(0, DETAIL_MATCHES);
};

/** 第三层：只展开最差三场的现有三栏事实（行动三栏 + 终局事实）。 */
const renderWorst = (facts: readonly MatchFacts[]): string => {
  const worst = worstMatches(facts);
  const blocks = worst.map((fact) => {
    const reading = fact.reading;
    const snapshot =
      reading === undefined
        ? "本场没有观测行，快照读数与终局事实都未知，未将缺失解释为零。"
        : `快照 delivered=${String(reading.delivered)}，captures=${String(reading.captures)}，noScoreSource=${String(reading.noScoreSource)}。`;
    return `- 第 ${String(fact.match.matchIndex + 1)} 个对局：${snapshot}\n${renderActions(reading)}\n${renderTerminal(fact.kind === "observed" ? fact.summary : null)}`;
  });
  const empty = worst.length === 0 ? ["  （没有可展开的场次：既无终局事实，也无观测行。）"] : [];
  return [
    `${sectionHead(FEEDBACK_SECTIONS.worst)}（排序：候选名次积分升序 → 候选领土分升序 → 场次升序；终局未知的场次不进排序、不足三场时按场次补足，不当作零分）`,
    ...empty,
    ...blocks,
  ].join("\n");
};

/**
 * 完整观测的三节：**节号**（`sed` 的锚点）与**节名**。
 *
 * 这份常量有两个读者，而它们必须逐字一致：`renderScoreSourceFeedback` 拼的那三行标题行
 * （`sectionHead(...)` 之后接各自的括注），与 `renderObservationsNav` 那行导航——导航教模型
 * 用 `sed -n '/^二、/,/^三、/p'` 取某一节，锚的就是节号。曾经两者各抄一份：改标题时导航不会
 * 跟着改，于是模型照着导航取到一个已经不存在的节名，而 stdout 里看不出这件事。
 *
 * 节号只以「锚点」的身份出现在这里（它是 `sed` 用来切段的东西），不是给人读的序号。
 */
const FEEDBACK_SECTIONS = {
  diff: { mark: "一、", title: "对差表" },
  matches: { mark: "二、", title: "逐场一行" },
  worst: { mark: "三、", title: "最差三场" },
} as const;

/** 一节的标题行开头（节号 + 节名）；三个渲染函数都在它后面接自己的括注。 */
const sectionHead = (section: { readonly mark: string; readonly title: string }): string =>
  `${section.mark}${section.title}`;

/**
 * 口径尾注：解释各栏怎么读，不解释为什么。
 *
 * ── 对差表那三栏的口径为什么住在这里 ──
 *
 * 「Δ = 本次评测 − 上一次评测，分差 = 第一名领土分 − 候选领土分，末位 = 名次为本场最差名次」
 * 那句一百三十字的括注原先挂在观测文件**与**回执的对差表标题上——同一句解释有两个家，而回执
 * 那一份是每一轮都要重付的常驻字节。口径的读者是「要判读一行数」的人，那种人打开的是这份文件；
 * 回执只需要表头把列名摆出来。所以它搬到这里，回执那边一个字不留。
 */
const FEEDBACK_TRAILER =
  "对差表：Δ积分 = 本次评测该格的平均名次积分 − 上一次评测同一格的平均名次积分；分差 = 第一名领土分 − 候选领土分；末位 = 本场名次为本场最差名次、含并列，四方全并列时不算。Δ积分写作 — 有两种情形：第一次评测没有对照物，或参与比较的某一侧该格终局未知（不给一个不可比的数）；观测文件里那一节还多一列 Δ分差，同法。回执里逐场那一行是 #场次 图 座位 名次 四方领土分（按座位 0..3） 结束原因，它不带镜像标注。调用、即时错误返回与结算事实分别计量；undefined 返回不代表行动生效。movedSteps 是实际格移动次数，captureEvents 是占点事件次数，productionOrdersStarted 是开始订单数。快照读数不覆盖全部结算变化。终局 tick 是已执行 tick 数；淘汰 tick 为从零开始的编号。名次积分按并列占用名次区间均分；timeout 的第一名不代表胜利。这些观测不说明原因；依据既有契约返回完整脚本。";

/**
 * 一个候选在这张网格上的**头条读数**：Σ 名次积分、它的分母与「终局可用几场」。
 *
 * ── 分母是**计划场数**，与档案里的那一个数同源 ──
 *
 * 头条的均分与 `TrialGridScore.averagePoints`（`trial-grid-summary.ts`：`totalPoints /
 * plan.matches.length`）必须是**同一个数**。曾经不是：头条拿「终局可用场数」当分母，缺场时
 * 均分比整张网格的分数好读一点——于是模型读到的「我的分数」与最终成绩不是一件事，而它没有
 * 任何办法从回显里看出这两者不同。这不是体现「缺失不补零」，是把一个缩了的分母伪装成成绩。
 *
 * Σ 仍然**只累加终局可用的场次**（那是 `coverageLine` 的口径，缺失不补零）；缺了几场靠文案
 * 说清，不靠缩小分母：`名次积分平均 1.50，按 8 场计；终局可用 7 场`。缩分母不许隐形，
 * 而「缺场」本身也仍然摊开写着——两个事实都要在，不能让一个替另一个说话。
 *
 * 算术放在这里而不是服务里：这是**渲染的口径**，与对差表、逐场一行同一族；服务只负责把
 * `readings` 与 `plan` 递过来。
 */
export type ScoreHeadline = {
  /** Σ 逐场候选名次积分（只累加终局可用的场次）。 */
  readonly totalPoints: number;
  /** 均分的分母：**计划场数**（`plan.matches.length`），与档案里的 `countedMatches` 同源。 */
  readonly countedMatches: number;
  /** 终局可用的场数（Σ 实际累加了几场）。与分母不是一个数，缺场时两者不同。 */
  readonly knownMatches: number;
  /** `totalPoints / countedMatches`；计划里一场都没有时为 0。 */
  readonly averagePoints: number;
};

export const scoreHeadlineOf = (
  readings: readonly TrialObservationLine[],
  plan: TrialPlan,
): ScoreHeadline => {
  const known = factsOf(plan, readings).filter(
    (fact): fact is ObservedMatch => fact.kind === "observed",
  );
  const totalPoints = known.reduce((sum, fact) => sum + fact.points, 0);
  return {
    totalPoints,
    countedMatches: plan.matches.length,
    knownMatches: known.length,
    averagePoints: plan.matches.length === 0 ? 0 : totalPoints / plan.matches.length,
  };
};

/**
 * 总分的写法：整数原样、半数写一位（`48` / `47.5`）。
 *
 * 总分是「Σ 每场名次积分」，场数固定、单场 0..3，所以它只可能是整数或 `x.5`——两位小数在这
 * 一格里没有信息量（`47.50` 与 `47.5` 是同一个数，却多一位噪声）。头注以前写的就是「半数写
 * 一位」，实现却是 `toFixed(2)`：`47.5` 印成 `47.50`。这里以头注为准改实现。其余情况（理论
 * 上不该出现）落回 `number2`，不在这里断言「不可能」。均分才是 `1.4583` 那一种，仍走 `number2`。
 */
const pointsLabel = (value: number): string =>
  Number.isInteger(value)
    ? String(value)
    : Number.isInteger(value * 2)
      ? value.toFixed(1)
      : number2(value);

/**
 * `evaluate` 回显的**头条**：本次总分、名次积分平均与「第几次」。
 *
 * ── 为什么头条必须是这一句 ──
 *
 * 真档里模型把 `平均领土分 0.00` 读成垫底（R25/R37：连着整文件重写，中间零测量），因为回显里
 * 没有任何一个「这次打了多少分」。名次积分是这张网格的**成绩**，领土分只是一格里的分解；所以
 * 头条给前者。
 *
 * 「第 N/M 次」也在这里：额度只在用完那一刻才可见时，模型会在还剩一次的时候不再用（R48）。
 * 次数因此必须随每一次回显走，而不是只在拒绝里出现。
 *
 * ── 为什么是这一种紧凑写法 ──
 *
 * 这一行每一轮都要重发（回执进历史，只追加）。旧版是「本次总分 15（名次积分平均 1.88，按 8 场
 * 计，第 3/3 次）」——它把两个数之间塞进三个字段名，而那三个名字模型读一遍就记住了。紧凑版
 * `总分 15 (均 1.88/8场) 第 3/3 次` 是同样的事实，少一半字节：省下来的额度换成了下面那 8 行
 * 逐场（那才是模型真缺的信息）。
 *
 * 分母仍然是**计划场数**（与档案里的 `averagePoints` 同源），缺场时把「终局可用几场」挂在括号
 * 里明说，不靠缩分母表达。`未知` 那一档保留原来那句「不将缺失解释为零」——它挡的是「0 分」这
 * 种读法，不能因为排版变紧凑就丢掉。
 */
export const renderScoreHeadline = (
  readings: readonly TrialObservationLine[],
  plan: TrialPlan,
  call: number,
  callLimit: number,
): string => {
  const headline = scoreHeadlineOf(readings, plan);
  const turn = `第 ${String(call)}/${String(callLimit)} 次`;
  // 一场都不可用时只报「未知」，不把缺失写成 0 分（与 `coverageLine` 同一口径）。
  if (headline.knownMatches === 0) {
    return `总分未知(没有终局可用的场次,未将缺失解释为零) ${turn}`;
  }
  // 缺场时在均分那一格里加一格 `终局可用`,不缩分母（缩了读者看不出这两者是两个数）。
  const coverage =
    headline.knownMatches === headline.countedMatches
      ? ""
      : `,终局可用 ${String(headline.knownMatches)} 场`;
  return (
    `总分 ${pointsLabel(headline.totalPoints)} ` +
    `(均 ${number2(headline.averagePoints)}/${String(headline.countedMatches)}场${coverage}) ${turn}`
  );
};

/**
 * `evaluate` 回执的**范围声明**:这一条回执自己已经含什么、哪些只在观测文件里。
 *
 * ── 它解决的是哪一类浪费 ──
 *
 * 真档(第二轮 71 条请求那次会话)里模型在两次评测之后各花了**两步**去读观测文件
 * (`sed -n '/^二、/,/^三、/p' .observations/<n>.md | head -40`):它想知道「这 32 场具体打成什么
 * 样」,而回执只说「明细在那份文件里」——于是它把「导航」读成了「完整明细在那边,我得去拿」。
 *
 * ── 为什么这句必须跟着「回执里真有什么」改口 ──
 *
 * 上一版写的是「本回执已含总分与一、对差表;二、逐场一行与三、最差三场是逐局明细」。逐场一行
 * 进了回执之后,那后半句就是**假话**:模型会拿「逐场一行在文件里」去对,对不上之后它再也不信
 * 这份回执——一种不一致换成另一种。同理也不能反过来吹成「已含三节」:最差三场的三栏正文真的
 * 不在 stdout 上。所以这句只说**真的有**的那三样(总分、对差表、逐场一行),并说清文件里只剩
 * 最差三场那一节——「某一场到底出了什么事」才需要它。
 *
 * 节名与节号只从 `FEEDBACK_SECTIONS` 取(与导航行、观测文件的三行节标题同一个家),所以改标题
 * 不会让这句话点到一节取不到的名字。
 */
export const renderReceiptScope = (): string =>
  `本回执已含总分、${sectionHead(FEEDBACK_SECTIONS.diff)}与${sectionHead(FEEDBACK_SECTIONS.matches)}:` +
  `判定这一版够用,不必回读观测文件(文件里只剩${sectionHead(FEEDBACK_SECTIONS.worst)},` +
  "某一场的三栏明细)";

/**
 * `evaluate` 的 stdout 末行：指向观测文件的**直接导航**。
 *
 * ── 为什么它现在这么短 ──
 *
 * 逐场一行进了回执之后,文件里只剩「三、最差三场」与尾注,于是旧那行导航(把三节都列一遍,再
 * 附一句 `sed -n '/^二、/,/^三、/p'`)既长又不真:它教模型去取两节已经不在文件里的正文。现在
 * 它只说三件事:文件在哪、里面还剩哪一节、怎么取到它(一条 `grep -n` 拿行号 + 一条 `sed -n`)。
 * 这一行每一轮都要重付,而它的读者是刚看完一条回执的模型——那一刻它需要的是**一个地址与一条
 * 命令**,不是一张目录。
 *
 * 末句「不要整读」是**处方**,不是补充说明:真档里模型把「有地方可读」读成「得先读一遍」,
 * 于是两次评测之后各花两步读完整份文件,再回来看表。
 *
 * 节名与节号**只从 `FEEDBACK_SECTIONS` 取**：那一份就是三个标题行的真源，`sed` 的锚点与这里
 * 点的节同源，所以改标题不会让这条导航指向一个取不到的节名。
 */
export const renderObservationsNav = (observationsPath: string): string =>
  `明细 ${observationsPath}（只有${sectionHead(FEEDBACK_SECTIONS.worst)}那一节与尾注;` +
  `\`grep -n '^${FEEDBACK_SECTIONS.worst.mark}'\` 拿行号,再 \`sed -n 'a,$p'\` 取;尾注 tail。不要整读）`;

/**
 * `evaluate` 的 **stdout** 那一块：覆盖声明 + 紧凑对差表 + 逐场一行（「观测外置，而不是压缩」）。
 *
 * 常驻观测要压在 1k token 以内，靠的不是压缩（增量渲染拿确定性换体量、回溯时逼模型重跑），
 * 而是**外置**：最差三场的三栏明细落在 `/workspace/.observations/<n>.md`，模型按需读。
 * 与全文共用同几个渲染函数（覆盖声明、格与行序），所以两块不会是两份会漂的规则。
 *
 * ── 逐场一行为什么在回执里 ──
 *
 * 旧回执只给聚合对差表,于是「这一版打成什么样」这个问题要打开文件才回答得了:真档里模型两次
 * 评测之后各花**两步**去读它。八行紧凑逐场约三百字符,而同样的字节在文件里要连着两百字的列序
 * 表头;省下来的常驻字节从散文里出(旧回执六成是重复的字段名)。所以回执现在真的含逐场一行,
 * 文件只剩「三、最差三场」那一节——`renderReceiptScope` 说的就是这件事,不能再说反了。
 *
 * 头条（`renderScoreHeadline`）与那一行导航不在这里：它们由 `host/evaluate-service.ts` 拼在
 * 首行与末行，因为它们带上「第几次评测」这个**会话级**事实——本模块只认识读数与计划。
 *
 * `previous` 是上一次评测同一张网格的读数（第一次评测没有上一次 → Δ积分写 `—`）。
 */
export const renderScoreSourceSummary = (
  readings: readonly TrialObservationLine[],
  plan: TrialPlan,
  previous?: readonly TrialObservationLine[],
): string => {
  const facts = factsOf(plan, readings);
  const earlier = previous === undefined ? undefined : factsOf(plan, previous);
  return [
    coverageLine(plan, facts),
    renderReceiptTable(plan, facts, earlier),
    renderMatchLines(facts, new Set()),
  ].join("\n");
};

/**
 * 完整观测（落 `/workspace/.observations/<n>.md`）：陪练池身份与覆盖声明 → 对差表 → 逐场一行 →
 * 最差三场明细。
 *
 * `previous` 是**上一次评测**同一张网格的读数（第一次没有上一次 → undefined，对差表写
 * 「无上一次评测」）。
 * `candidateScriptSha256` 是本候选的编译产物摘要：给了才能把「候选与某位对手字节相同」的
 * 场次逐场标出来（阈值判定就是字节相等，不靠名字或分数猜）。
 * 只陈述本候选的白名单事实；不从读数推断原因或给策略建议。
 *
 * ── 首行那句「回显没给全时才读」为什么在这份文件里也写一遍 ──
 *
 * `evaluate` 的回执已经给了总分、对差表与导航，所以模型**照理**不该为判这一版好坏来读这份
 * 文件——可它打开这份文件的那一刻，眼前只有这几行，回执早就不在视野里了。票 14 把「回显没
 * 给全时才读」写进 `prompts/agent.md` 与 `evaluate` 的范围声明，这两处都只在**回执那一侧**
 * 说话；文件这一侧不说，等于让「已经把事情办完的模型」在打开文件时重新读一遍全文。
 *
 * 所以首行在报完事实之后补一句**处方性的定位**（不是策略建议）：这份文件是逐局明细，
 * 只在回显没回答的那一个问题上有用。它不进 `harnessDigest`——它不是模型一步看到的观测，
 * 而是它主动打开的一份文件的内容；`renderScoreSourceFeedback` 也不在身份清单里。
 */
export const renderScoreSourceFeedback = (
  readings: readonly TrialObservationLine[],
  plan: TrialPlan,
  previous?: readonly TrialObservationLine[],
  candidateScriptSha256?: string,
): string => {
  const facts = factsOf(plan, readings);
  const earlier = previous === undefined ? undefined : factsOf(plan, previous);
  return [
    `试跑观测：本候选实际完成的 ${String(readings.length)} 个对局。` +
      "这份文件是**逐局明细**:判这一版够不够用,回显（总分、对差表与逐场一行）已经给全了,不必读这里;" +
      "回执里只剩第三节(最差三场)没给——某一局到底出了什么事,才按下面的节取一小段。",
    renderSparringPool(plan),
    coverageLine(plan, facts),
    renderDiffTable(plan, facts, earlier),
    renderMatchList(plan, facts, mirroredScriptIds(plan, candidateScriptSha256)),
    renderWorst(facts),
    FEEDBACK_TRAILER,
  ].join("\n");
};

/** 座位序（对差表的行序：先座位、再地图）。 */
const SEATS = [0, 1, 2, 3] as const satisfies readonly TrialPlanSeat[];

/** 只有这三场展开完整明细；三层里剩下两层每场只占一行（或一格）。 */
const DETAIL_MATCHES = 3;
/** matchIndex 列表：短就全列，长就列前五个并写明总数（体积上限下仍逐场可辨）。 */
const indexList = (indexes: readonly number[]): string => {
  const format = (values: readonly number[]): string =>
    values.map((index) => `#${String(index).padStart(2, "0")}`).join(" / ");
  return indexes.length <= 5
    ? format(indexes)
    : `${format(indexes.slice(0, 5))} … 共 ${String(indexes.length)} 场`;
};

/**
 * 覆盖声明：读数少于计划场数时单独说一句，不把没跑到的场次当零分插进平均。
 *
 * 行动事实的覆盖也在这里说**全网格**的账：完整多少场、缺失多少场、不完整多少场，并在有缺口时
 * 点名场次。否则「只有最差三场报告行动事实」会让其余场次的缺失看起来不存在（那正是把缺失
 * 写成零）。
 */
const coverageLine = (plan: TrialPlan, facts: readonly MatchFacts[]): string => {
  const known = facts.filter((fact) => fact.kind === "observed").length;
  const readings = facts.filter((fact) => fact.reading !== undefined).length;
  const actionOf = (fact: MatchFacts) => fact.reading?.actionFacts;
  const missing = facts.filter((fact) => actionOf(fact) === undefined);
  const partial = facts.filter((fact) => {
    const actionFacts = actionOf(fact);
    return actionFacts !== undefined && actionFacts.complete !== true;
  });
  const complete = facts.length - missing.length - partial.length;
  const detailOf = (indexes: readonly MatchFacts[]): string =>
    indexes.length === 0 ? "" : `（${indexList(indexes.map((fact) => fact.match.matchIndex))}）`;
  // 齐了的那一态压成一行两格(「覆盖 8/8 场 · 行动事实完整 8/8」);有缺口时把缺口摊开——
  // 「缺失不补零」这条口径只有缺口真的存在时才有话要说,而那时它必须说全(点名场次)。
  const gaps =
    missing.length === 0 && partial.length === 0
      ? ""
      : `;行动事实缺失 ${String(missing.length)} 场${detailOf(missing)},不完整 ${String(partial.length)} 场${detailOf(partial)}——一律不补零`;
  // 「终局可用」只在它真的少于读数时出现:两者同一个数时那一格没有信息量。
  const usable = known === readings ? "" : `(终局可用 ${String(known)})`;
  return (
    `覆盖 ${String(readings)}/${String(plan.matches.length)} 场${usable}` +
    ` · 行动事实完整 ${String(complete)}/${String(facts.length)}${gaps}`
  );
};
