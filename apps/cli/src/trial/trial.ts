/**
 * 冻结期试跑的**纯判定与反馈文案**（不经引擎、不起 VM）。
 *
 * ── 为什么这一格是纯的 ──
 *
 * 「触限怎么被记录下来」（runner 包装、tick 归因）归 `match-run.ts`，它经真实 `runMatch`
 * 覆盖；「记录下来后怎么判、怎么讲」归这里，断言不需要 VM。两件事拆在两处，
 * 于是本文件的测试毫秒级，而真沙箱的开销只落在必须有它的那一侧。
 *
 * ── 探针的三档文案也在这里，理由同一条 ──
 *
 * 探针的「已经崩了」那一档**直接调** `renderBlockedTrip`：不是"也写了一份相似的话"，而是同一次调用
 * ——分叉的形状是「模型在探针里读到 X、evaluate 里读到 Y」，读侧完全看不出来。
 *
 * 另两档（贴边 / 充裕）的读数栏另有自己的说法（`PROBE_TRACK_NAMES`），两层不是同一张表：
 * 拦下话术说的是"脚本**崩了**"，读数栏说的是"轨名 + 值/上限（占比）"的**键值对**，那里三条预算轨
 * 都在（含内存）。两者**不重叠也不应合并**：一张是判负句子的词汇，一张是读数行的列名。
 *
 * ── 盯哪条轨：跟着「什么会判负」走，不跟着「什么会花钱」走 ──
 *
 * 试跑拦下的唯一理由曾经是「预算触限」（事件 / API 两轨）。那条规则变了：超预算只作废那一 tick 的
 * 意图，不累加异常、不判负（见 `rules.md` §8）。于是「预算触限即打回」也跟着降级为**只记录**——
 * 否则新规则在试跑阶段就被旧判据拦死。现在盯的是**唯一一条会判负的轨**：未被吞掉的异常
 * （`UNCAUGHT_EXCEPTION_TRACK`）。预算触限照样记进 `trips` 与 stderr 留痕，只是不进结论。
 *
 * 场数、地图、种子、座位、对手都在**试跑计划**里（形状在 `@model-war/schema` 的
 * `trial-plan.ts`，构造与校验在 `@model-war/runner` 的 `trial-plan.ts`）。本文件只接计划、
 * 判计划跑出来的触限、按计划里的取值讲结论——于是「把当前配置换成网格」不再需要改这一格。
 */

import { UNCAUGHT_EXCEPTION_TRACK } from "@model-war/engine/runner";
import {
  PROBE_NEAR_LIMIT_RATIO,
  PROBE_TRIP_EVIDENCE_MISSED,
  PROBE_TRIP_EVIDENCE_TOTAL,
  TRIAL_CANDIDATE_SEAT,
  quotaLastChanceNote,
  type ReplaySeat,
  type TrialPlan,
} from "@model-war/schema";

import type { PeakUsageReading } from "./peak-usage.js";
import type { ScoreSourceReading } from "./score-source.js";

/**
 * 试跑看的那条轨：`loop()` 抛出的、脚本没吞掉的异常。
 *
 * 它是**唯一**会累加 `exceptionTicks` 的轨，也就唯一对应「会被判负出局」这件事（判负阈值仍允许
 * 若干次，试跑按零容忍更严一档打回）。三条预算轨（事件 / API / 内存判罚线）**不在**这里：
 * 超限只作废那一 tick 的意图，不判负——把它们当拒收理由等于用旧规则拦新规则。
 */
export const WATCHED_TRACKS: readonly string[] = [UNCAUGHT_EXCEPTION_TRACK];

/** 执行器交回的一条触限记录：座位与 tick 由记录器在调用点补齐（与步 0 同源）。 */
export type RecordedTrip = {
  readonly matchIndex: number;
  readonly tick: number;
  readonly seat: ReplaySeat;
  /** 轨名：执行器的原生词（如 `eventTickLimit`）。 */
  readonly track: string;
  readonly value: number;
  readonly limit: number;
};

/** 试跑结论：通过，或拦下并带上首触明细（第几场、第几 tick、哪项预算、超了多少）。 */
export type TrialVerdict =
  | { readonly passed: true }
  | { readonly passed: false; readonly trip: RecordedTrip };

/** 每个场次的候选座位由计划给（v1 恒 0；网格起逐场轮转）。 */
export type CandidateSeatOf = (matchIndex: number) => ReplaySeat;

/**
 * 按到达序取首条"候选座位在看轨上"的触限。有它即拦（零容忍），否则放行。
 *
 * 对手座位的触限（基准健康假设）与预算三轨的触限一律忽略：前者不算候选的账，后者只作废那一 tick
 * 的意图、不判负（它们是**记录**，不是拒收理由）——两处分工，出局只留给真崩溃。
 *
 * `candidateSeatOf` 缺省取 v1 的固定座位，便于不起计划的单元用例直接断言判定规则。
 */
export const verdictOfTrips = (
  trips: readonly RecordedTrip[],
  candidateSeatOf: CandidateSeatOf = () => TRIAL_CANDIDATE_SEAT,
): TrialVerdict => {
  for (const trip of trips) {
    if (trip.seat === candidateSeatOf(trip.matchIndex) && WATCHED_TRACKS.includes(trip.track)) {
      return { passed: false, trip };
    }
  }
  return { passed: true };
};

/**
 * 按**完整计划**查候选座位；查不到就**抛**，不 `?? 0`。
 *
 * ── 为什么不是 `plan.matches[i]?.candidateSeat ?? 0` ──
 *
 * 那个兜底是一个静默假绿的入口：计划被裁短（比如有人为了「只跑前 8 场」把计划 `slice` 一遍）
 * 之后，`matches[10]` 缺席 → 座位算成 0 → 座位 3 的触限与它不符 → `verdictOfTrips` 判成
 * **通过**。触限还在，结论翻了，而日志里一个字都看不出来。
 *
 * 探针跑的就是计划的前缀，所以它必须拿**完整计划**查座位（`grid.ts` 的 `runTrialGridSubset`
 * 只收窄循环范围，不裁计划对象），缺项则大声失败而不是给一个座位。
 */
export const candidateSeatOfPlan = (plan: TrialPlan): CandidateSeatOf => {
  return (matchIndex: number): ReplaySeat => {
    const match = plan.matches.find((candidate) => candidate.matchIndex === matchIndex);
    if (match === undefined) {
      throw new Error(
        `候选座位查不到：计划里没有第 ${String(matchIndex)} 场` +
          "（判座位必须拿完整计划；裁剪过的计划会把触限判成通过）",
      );
    }
    return match.candidateSeat;
  };
};

/** 预算触限的面向模型说法（只留痕、不拦时那句话的"哪项预算"一栏）。 */
const TRACK_LABELS: Record<string, string> = {
  eventTickLimit: "单 tick 控制流事件计数",
  apiCallTickLimit: "单 tick API 调用计数",
  memoryTickCeiling: "内存判罚线",
};

/**
 * 渲染面向模型的试跑反馈（逐字回喂，不加引擎内部诊断）。
 *
 * 通过：写明场数、地图与种子（可复现信息，全部取自计划）；拦下：写明第几场、第几 tick 崩的，
 * 并说清「崩了」与「算得慢」不是一件事。
 */
export const renderTrialFeedback = (verdict: TrialVerdict, plan: TrialPlan): string => {
  const matchCount = plan.matches.length;
  if (verdict.passed) {
    return (
      `试跑通过：${String(matchCount)} 场（地图 ${plan.maps.map((map) => map.name).join(" / ")}，` +
      `种子 ${plan.matches.map((match) => String(match.seed)).join(" / ")}）无未捕获异常。`
    );
  }
  return renderBlockedTrip(verdict.trip, matchCount);
};

/**
 * 拦下时的那段话术（**唯一一份**）：`evaluate` 的反馈与探针的「已经崩了」档都用它。
 *
 * `matchCount` 是"这一轮算几场"：`evaluate` 传计划的整场数，探针传它实际跑的前缀场数。
 * 两档的差别只在这一个数，措辞逐字相同——探针里读到的那句「第几场崩的、怎么改」必须与
 * evaluate 拦下时读到的一字不差。
 *
 * 拦下的唯一理由是**未捕获异常**（`WATCHED_TRACKS` 只有那一条轨，见文件头注）。所以这段话不必
 * 分轨讲，也**不必**报读数/上限：那条轨没有可标定的上限，观测值恒是 1/1，写出来只会让模型去
 * 调一个不存在的旋钮。
 */
const renderBlockedTrip = (trip: RecordedTrip, matchCount: number): string =>
  `试跑未通过：候选脚本在第 ${String(trip.matchIndex + 1)} 场` +
  `第 ${String(trip.tick)} tick 抛出了未被吞掉的异常。\n` +
  `- 一次未捕获异常就是一次异常计数，累计到上限即判负出局；这与「算得慢」是两件事` +
  `（预算超限只作废那一 tick 的意图，不判负）。\n` +
  `${String(matchCount)} 场试跑零容忍：任一场崩了即打回。` +
  `请修掉那条会抛出异常的路径（用 \`isError\` 兜住失败的调用，别让它冒出 \`loop()\`）。`;

/**
 * 预算触限的留痕文案（只进 stderr，**不回喂、不拦**）。没有触限给空数组。
 *
 * 与 `renderScoreSourceObservation` 同一条纪律：这一档只记录。超预算在新规则下的后果只有
 * 「那一 tick 白跑」，试跑不该因为它拒收候选（拒绝「算得慢」会把新规则在试跑阶段拦死）。
 * 留痕仍有用：它是「这一版脚本在哪一场、哪一 tick、超了多少」的唯一出处。
 */
export const renderBudgetTripObservations = (trips: readonly RecordedTrip[]): readonly string[] =>
  trips.map((trip) => {
    const label = TRACK_LABELS[trip.track] ?? trip.track;
    return (
      `试跑观测（不拦）：候选在第 ${String(trip.matchIndex + 1)} 场第 ${String(trip.tick)} tick 触发` +
      `${label}超限（读数 ${String(trip.value)}，上限 ${String(trip.limit)}）——只作废那一 tick 的意图。`
    );
  });

/**
 * 「无得分来源」的留痕文案（只进 stderr，**不回喂、不拦**）。未命中给 `null`。
 *
 * 只观测的理由与口径见 `score-source.ts` 头注；升级为判定另票裁决。
 *
 * 留痕行数通常等于场数：网格执行器不早停，触限之后的后场照样跑、照样有读数。
 * 某一场作废且重跑仍作废时整轮 infra，这一轮不落盘（上一轮跑完的证据留在盘上）。
 */
export const renderScoreSourceObservation = (
  matchIndex: number,
  reading: ScoreSourceReading,
): string | null => {
  if (!reading.noScoreSource) {
    return null;
  }
  return (
    `试跑观测（不拦）：候选在第 ${String(matchIndex + 1)} 场整局无交付、无占点` + `（无得分来源）。`
  );
};

/** 一 MiB 的字节数：内存读数按 MB 讲（`1.1/4.0 MB`），与试探时的直觉同一量级。 */
const MIB = 1024 * 1024;

/**
 * 探针要讲的三条轨的上限（取自 `budgetOf(ruleset)`）。缺席 = 该轨未启用，不显示。
 *
 * 内存那条用的是 `memoryTickCeiling`（tick 末存活堆的判罚线），**不是** `memoryLimit`
 * （VM 分配上限）：探针报的是"这条轨最坏用了多少"，判那条轨的线才是可比的对照物。
 */
export type ProbeLimits = {
  readonly eventTickLimit?: number;
  readonly apiCallTickLimit?: number;
  readonly memoryTickCeiling?: number;
};

/** 一条轨在探针文案里的读数：轨名（长/短两种写法）+ 读到的值 + 它的上限。 */
type ProbeTrack = {
  readonly track: "eventTickLimit" | "apiCallTickLimit" | "memoryTickCeiling";
  /** 贴边档用的完整说法（"单 tick 控制流事件 480/500（上限的 96%，贴边）"）。 */
  readonly label: string;
  /** 充裕档用的短说法（"事件 120/500（上限的 24%，未越线）"）。 */
  readonly short: string;
  readonly value: number;
  readonly limit: number;
};

/**
 * 一条读数的**判定档**：读数行一律带它，而不是只在 ≥80% 时才提醒。
 *
 * ── 为什么每条都要带（R31 现象）──
 *
 * 旧形状是「≥80% 进贴边档并写『已经贴边』，其余进充裕档，但读数行只有 `(24%)`」——一个 50% 的
 * 读数在文案里长得像一个**指标**，于是模型把它当成「有问题、要优化」的目标去调它，白烧几轮。
 * 判定档要的就是把「这是余量，不是问题」写给每一条读数读："未越线" 三个字比一个百分比明确。
 *
 * ── 为什么只有两档（不是三档）──
 *
 * `PROBE_NEAR_LIMIT_RATIO` 只给「贴边」一个阈值，所以读数行只可能是这两档之一；
 * "崩了" 那一档永远走 `renderBlockedTrip`（`probeReportOf` 的崩溃分支），读数行里不会出现它。
 * 三档的说法进 `ProbeReport.nearLimit` / `verdict`，那两位进档案与退出码，**语义一个字不改**。
 */
const bandOf = (track: ProbeTrack): "贴边" | "未越线" =>
  track.value >= track.limit * PROBE_NEAR_LIMIT_RATIO ? "贴边" : "未越线";

/**
 * 读数行的列名：与留痕话术那一张表（`TRACK_LABELS`）分开，见文件头注那段。
 *
 * `label` 比 `TRACK_LABELS` 少两个字（"计数"）：那两个字在留痕句子里是主语的一部分
 * （"…计数超限（读数 61234，上限 50000）"），而在一条读数行里紧跟着数字（"…单 tick
 * 控制流事件 48000/50000（上限的 96%，贴边）"）就成了重复。两种说法服务两种句式，不是两份真源。
 */
const PROBE_TRACK_NAMES = {
  eventTickLimit: { label: "单 tick 控制流事件", short: "事件" },
  apiCallTickLimit: { label: "单 tick API 调用", short: "API" },
  memoryTickCeiling: { label: "内存", short: "内存" },
} as const;

/**
 * 探针的读数列：只列**采到且启用着**的轨。
 *
 * 一条轨没采到就不列——写成 `0/500` 是这一整条通道唯一能造成的静默错误（"没量"读成"用了 0"）。
 * 三条都没采到时上层走"没采到读数"那一档，而不是假装全 0。
 */
const probeTracksOf = (
  peakUsage: PeakUsageReading | undefined,
  limits: ProbeLimits,
): readonly ProbeTrack[] => {
  if (peakUsage === undefined) return [];
  const tracks: ProbeTrack[] = [];
  const push = (
    track: ProbeTrack["track"],
    value: number | undefined,
    limit: number | undefined,
  ): void => {
    // `limit <= 0` 等于这条轨没启用（预算键缺席时不传字段，值 0 也没有判据意义）。
    if (value === undefined || limit === undefined || limit <= 0) return;
    tracks.push({ track, ...PROBE_TRACK_NAMES[track], value, limit });
  };
  push("eventTickLimit", peakUsage.eventCount, limits.eventTickLimit);
  push("apiCallTickLimit", peakUsage.apiCalls, limits.apiCallTickLimit);
  push("memoryTickCeiling", peakUsage.memoryBytes, limits.memoryTickCeiling);
  return tracks;
};

/**
 * 一个读数怎么写进文案：计数按整数，内存按 MB（一位小数），都带「占上限的 X%」与判定档。
 *
 * 逐字形状（spec 的 `事件 25000/50000（上限的 50%，未越线）`）：
 * `<轨名> <读数>/<上限>（上限的 X%，未越线｜贴边）`。内存那条的读数与上限都带 `MB` 后缀。
 */
const describeTrack = (track: ProbeTrack, form: "label" | "short"): string => {
  const percent = `${String(Math.round((track.value / track.limit) * 100))}%`;
  const name = form === "label" ? track.label : track.short;
  const value =
    track.track === "memoryTickCeiling"
      ? `${(track.value / MIB).toFixed(1)}/${(track.limit / MIB).toFixed(1)} MB`
      : `${String(track.value)}/${String(track.limit)}`;
  return `${name} ${value}（上限的 ${percent}，${bandOf(track)}）`;
};

/**
 * 把两个命令行 flag 的原文解析成配额（`undefined` = 这一档不提次数）。
 *
 * ── 为什么这条解析住在这里而不是入口里 ──
 *
 * 它是**纯判定**：给定两串字节，回答「能不能说出第 N/M 次」。放在入口里就只能靠 `spawn` 一个
 * 真子进程去测（那是 e2e 的量级），放在这里就能毫秒级钉住三条边界：缺一个、非正整数、正常。
 * 入口只负责把 `--probe-call` / `--probe-limit` 的原文交给它。
 *
 * 缺任何一侧都不提次数：手工冒烟没有 gen 的计数器，硬编一个 `1/5` 会是假话。
 */
export const probeQuotaOf = (
  callArg: string | undefined,
  limitArg: string | undefined,
): { readonly call: number; readonly limit: number } | undefined => {
  if (callArg === undefined || limitArg === undefined) return undefined;
  const call = Number(callArg);
  const limit = Number(limitArg);
  if (
    !Number.isSafeInteger(call) ||
    !Number.isSafeInteger(limit) ||
    call < 1 ||
    limit < 1 ||
    call > limit
  ) {
    return undefined;
  }
  return { call, limit };
};

/**
 * head 里那一截「第 N/M 次探针」；没有配额时是空串（手工冒烟不提次数）。
 *
 * ── 只剩最后一次时它改口成祈使 ──
 *
 * 「第 2/5 次」是一个**读数**，它把「还剩几次」留给模型自己减，而真档里模型的减法是「攒着」：
 * 最后 32 轮零 `evaluate`，8 次 `write` 白烧 73,869 token（占总量 50.9%）。所以只剩一次时这一截
 * 要说清**后果**（现在不用就作废）——那句话的真源在 `@model-war/schema` 的 `quota-note.ts`，
 * gen 侧两个服务的拒绝档读的是同一份，两处不会各写一句。
 */
const quotaLabelOf = (
  quota: { readonly call: number; readonly limit: number } | undefined,
): string => {
  if (quota === undefined) return "";
  const label = `第 ${String(quota.call)}/${String(quota.limit)} 次探针`;
  const lastChance = quotaLastChanceNote(quota.call, quota.limit);
  return lastChance === "" ? `（${label}）` : `（${label}：${lastChance}）`;
};

/** 探针报告：三档文案里选一档，并把判定一起交回（退出码与文案必须同源）。 */
export type ProbeReport = {
  /** 逐字回喂给模型的那段话（唯一允许回喂的内容）。 */
  readonly text: string;
  /** 前 N 场在候选座位上看轨的判定（`evaluate` 的零容忍规则，一个字不改）。 */
  readonly verdict: TrialVerdict;
  /** 有轨贴边（≥ `PROBE_NEAR_LIMIT_RATIO`）或已崩（拦下）。 */
  readonly nearLimit: boolean;
};

/**
 * 探针的三档文案（`probe` 工具回给模型的那一段）。
 *
 * ── 三档，不是两档 ──
 *
 * **已经崩了**：与 `evaluate` 拦下时**逐字同源**（`renderBlockedTrip`），只说"第几场
 * 第几 tick 崩的、怎么改"。**贴边**（任一条轨 ≥ 80%）：读数贴着上限，这一档是"绿色也有信息量"
 * 的落点。**充裕**（全部 < 80%）：把三条轨的最坏读数一起报出来。
 *
 * 注意「崩了」与「触限」是两档不同的事：预算触限在新规则下只作废那一 tick 的意图、不判负，
 * 所以它留在读数与留痕里（`budgetNote`），**不进**判定，也不把探针推到"已经崩了"那一档。
 *
 * ── 三档之上还有一条贯穿两档的东西：每条读数自带判定档 ──
 *
 * 贴边与充裕这两档的**每一条读数行**都写「上限的 X%，未越线 / 贴边」（`describeTrack`）。
 * 这不是装饰：只给百分比时，一个 50% 的读数在文案里长得像一个待修的指标，模型会把它当成优化
 * 目标去调（R31）。判定档要它读到的第一句就是「这条还有余量」。
 *
 * ── 后两档必须自带两句免责 ──
 *
 * 1. **这不等于整张网格通过**：探针只跑前缀，窗外那些场若崩了 `evaluate` 仍会拦下；
 * 2. **前缀会漏**：真档那批预算触限里，只有一部分落在前缀窗口内，窗外那几例的读数与留痕这一次
 *    看不到（例数由 `@model-war/schema` 的两个常量派生，不在这里手写）。
 *
 * 两句都不是客套：没有它们，"探针绿了"会被读成"整张网格过了"，而错了的那一半就是这份读数的
 * 代价。`PROBE_MATCH_LIMIT` 与 80% 的来历、以及那批触限例数的唯一一份都在
 * `@model-war/schema` 的 `probe-limits.ts`（它头注的漏检率一段与那两个常量：这一格与
 * `host/probe-service.ts` 都只说结论）。
 *
 * ── 后两档还有第三句：读数对应的是**哪一版**脚本 ──
 *
 * 探针量的是**当前**脚本，而读数会被模型带过好几步。真档（mimo 2026-11-20 那场）第 18 步读到
 * 充裕 60%，第 19–20 步整份重写脚本，第 22 步**没再 probe** 就 `evaluate`——评的是新脚本，手里
 * 是旧读数，于是第二次 `evaluate`（总共三次）直接被拦在第 6 场。所以有读数的那两档都要说一句
 * 「改过脚本就重新 probe」。
 *
 * 崩了那一档**不说这句**：那一档回的是 `renderTrialFeedback` 的逐字复用话术（崩了该做的是改，
 * 不是复测），加一句就与 `evaluate` 的拦下文案不再同源。
 */
export const probeReportOf = (options: {
  readonly plan: TrialPlan;
  /**
   * 这是本会话第几次探针（1 起），与它的上限。给了就把「第 N/M 次」写进 head。
   *
   * ── 为什么这两个数由 gen 传下来 ──
   *
   * 计数器在 gen 的 dispatcher（会话级状态），而本函数跑在一次子进程里：入口看不到本会话的
   * 历史，自己数只能是 1。所以两个数沿 `--probe-call` / `--probe-limit` 一路带下来。
   * 缺省（`undefined`）＝ 不加那句话，手工冒烟与旧调用点照旧。
   */
  readonly quota?: { readonly call: number; readonly limit: number };
  /** 实际跑了几场（探针的前缀场数，通常 `PROBE_MATCH_LIMIT`）。 */
  readonly matchCount: number;
  readonly trips: readonly RecordedTrip[];
  /** 候选座位逐 tick 的最坏占用读数；缺席 = 一条都没采到。 */
  readonly peakUsage?: PeakUsageReading;
  readonly limits?: ProbeLimits;
}): ProbeReport => {
  const covered = options.plan.matches.slice(0, Math.max(0, options.matchCount));
  const shape =
    `${String(new Set(covered.map((match) => match.candidateSeat)).size)} 座位 × ` +
    `${String(new Set(covered.map((match) => match.map)).size)} 地图`;
  const quota = quotaLabelOf(options.quota);
  const head = `probe：前 ${String(options.matchCount)} 场（${shape}）跑完${quota}。`;
  // ── 判定的窗口是**前 matchCount 场**，这是探针的契约 ──
  //
  // 窗口外的触限不进判定：探针只跑前缀，它回答的是"这 N 场怎么样"。那 N 场之外的场次有没有
  // 崩，探针**不知道**——这正是每份文案都带「这不等于整张网格通过」的理由。真实调用点
  // （`runTrialGridSubset`）本来就只产窗口内的 trips，这条过滤是窗口定义，不是"顺手丢点东西"。
  const windowed = options.trips.filter((trip) => trip.matchIndex < options.matchCount);
  // 座位按**完整计划**查（`candidateSeatOfPlan` 缺项即抛），不看有没有被裁过。
  const candidateSeat = candidateSeatOfPlan(options.plan);
  const verdict = verdictOfTrips(windowed, candidateSeat);
  // 候选座位上**不判负**的那些轨（三条预算轨）只留痕：它们不进判定，但「这一版在哪一场超了多少」
  // 仍是模型最想要的那条读数，所以照样写进文案。
  const budgetTrips = windowed.filter(
    (trip) => trip.seat === candidateSeat(trip.matchIndex) && !WATCHED_TRACKS.includes(trip.track),
  );
  const budgetNote =
    budgetTrips.length === 0
      ? ""
      : `另：前 ${String(options.matchCount)} 场里有 ${String(budgetTrips.length)} 次预算触限` +
        `（只作废那一 tick 的意图，不判负；逐条明细在 stderr 留痕）。`;
  if (!verdict.passed) {
    // 拦下那一段与 `evaluate` **逐字相同**（含"试跑零容忍"那句：零容忍规则是整张网格的
    // 规则，不因为探针只跑了前缀而变）。
    return {
      text: `${head}**已经崩了**：整张网格的 evaluate 会照同一段话术拦下。\n${renderBlockedTrip(
        verdict.trip,
        options.plan.matches.length,
      )}`,
      verdict,
      nearLimit: true,
    };
  }

  const total = options.plan.matches.length;
  const remaining = Math.max(0, total - options.matchCount);
  const disclaimer =
    `**这不等于整张 ${String(total)} 场通过**：另 ${String(remaining)} 场若崩了，` +
    "evaluate 仍会拦下。";
  // 前缀会漏那句只说**事实**（窗口外那些场的读数看不到），不逐场列号：那批触限例的两个数（总例数 /
  // 落在窗口外的例数）的唯一一份在 `@model-war/schema` 的 `probe-limits.ts` 头注与它的两个常量。
  // 模型需要的只是“前缀不等于整张”，不需要知道老档里那几例是哪几场（那是给人查的证据，
  // 不是给它看的任务）。抓到几例由两个常量**相减**得出，不在这里手写第二个 2/4。
  const caught = PROBE_TRIP_EVIDENCE_TOTAL - PROBE_TRIP_EVIDENCE_MISSED;
  const missRate =
    `前缀只看得到这 ${String(options.matchCount)} 场：真档 ` +
    `${String(PROBE_TRIP_EVIDENCE_TOTAL)} 例预算触限里只有 ${String(caught)} 例落在窗口内` +
    `（${String(caught)}/${String(PROBE_TRIP_EVIDENCE_TOTAL)}）——另 ` +
    `${String(PROBE_TRIP_EVIDENCE_MISSED)} 例落在窗外，这一次的读数与留痕都看不到它们。`;
  // 有读数的两档共用这一句（来历见函数头注第三段）：防止模型拿旧读数去 evaluate 新脚本。
  const retest = "读数只对应这版脚本；改动可能推高预算时再重新 probe，不是 evaluate 的必经步骤。";
  // 触限留痕那一句是**整行附加**的空串或一整行：空着时不能留下一个空行。
  const note = budgetNote === "" ? "" : `\n${budgetNote}`;

  const tracks = probeTracksOf(options.peakUsage, options.limits ?? {});
  if (tracks.length === 0) {
    return {
      text:
        `${head}最坏读数：这一轮没采到任何占用读数（缺席不是「用了 0」）。` +
        `${note}\n${disclaimer}\n${missRate}`,
      verdict,
      nearLimit: false,
    };
  }
  // 贴边档就是 `bandOf` 判成「贴边」的那些轨:比较式只写一处,不在这里再抄一遍。
  const near = tracks.filter((track) => bandOf(track) === "贴边");
  if (near.length > 0) {
    const readings = near.map((track) => describeTrack(track, "label")).join("、");
    return {
      text:
        `${head}最坏读数：${readings}。**已经贴边**：换个地图或组合就可能触限，` +
        `建议先降下来再 evaluate。${note}\n${retest}\n${disclaimer}\n${missRate}`,
      verdict,
      nearLimit: true,
    };
  }
  const readings = tracks.map((track) => describeTrack(track, "short")).join("、");
  return {
    text: `${head}最坏读数：${readings}。` + `${note}\n${retest}\n${disclaimer}\n${missRate}`,
    verdict,
    nearLimit: false,
  };
};

/** 只取文案（多数调用点只要这一段）。 */
export const renderProbeFeedback = (options: Parameters<typeof probeReportOf>[0]): string =>
  probeReportOf(options).text;
