/**
 * reporter:赛季报告的形状与序列化(hld §3.1 的 `runner:reporter`)。
 *
 * ── `report.json` 从「每局结果列表」升级成「可复算的排名数据」 ────────────────
 *
 * 最早是一份最小 `report.json`(每局的输入引用 + 名次 + 问题清单),就地扩展成
 * **可凭它 + 存档 + 种子独立重算排名**(hld §8.2)的产物:
 *   - 每局:`matchId` / `inputPath`(仓库根相对)/ `comboId` / `mapIndex` / `seedIndex` /
 *     `map` / `seed` / `seats`(4 条存档引用,下标 = `playerIndex`)/ `rankings`(下标 = 座位)/
 *     `reason` / `perMatchScores`(每座位得分);
 *   - 赛季:`runId` / `ruleset`(规则版本标注)/ `masterSeed` / `rankPoints`(取自赛季配置)/
 *     `strength`(`rankByStrength` 的强度主榜 + 算法标识 + 重抽样次数)/ `standings`
 *     (`rankSeason` 的输出**原样**,含 `countedMatches`,是参考列)/ `validationFailures[]` /
 *     `matchIssues[]`。
 *
 * **两个口径吃同一批对局、互不校准**:`strength` 是主榜(模型输出,带区间),`standings` 是
 * 参考列(名次积分记账)。两者从同一份 `matches` 各自算一遍,谁也不拿谁当输入——报告里并列
 * 展示、不做调和,冲突本身就是读数。
 *
 * **被剔除的失败局不进 `matches`、也不进对局均分的分母**:`countedMatches` 只由 `rankSeason`
 * 计,报告侧不另算一遍。剔除的局改记在 `matchIssues`(带 `excludedFromRanking: true` +
 * 退出码 + 重跑次数),不静默丢弃。
 *
 * ── 两份「失败」分两节,绝不合并(hld §8.4 / hld §8.3) ────────────────────
 *
 *   - `validationFailures`:gen 侧 `archive/<slug>/failed-<runId>.json`(模型没拿到参赛资格);
 *   - `matchIssues`:§8.4 的崩溃 / 超时 / 内存披露(参赛了但被剔除或需披露)。
 * 处置不同,合并会误导读者。失败名单由 `readFailureRecords` 扫盘填充。
 *
 * ── 人类面产物:report.md + narrative/<对局>.md ────────────────────────────
 *
 * `renderReportMarkdown` 把 `report.json` 的形状 + 代表性叙事摘要渲染成给人读的 Markdown
 * (排名表 / 代表性对局叙事 / 两份失败名单 / 规则版本标注);`renderNarrative` 把回放的
 * `events` 流渲染成一局的时间线。两者都是**纯函数**。
 *
 * 叙事**只消费 `events`**:`ReplayEvent` 只有 `{kind, subjectId}`,且 tick 行携带的是该 tick
 * 结算后的**状态**,所以叙事不能(也不该)回溯上一 tick 去补「这个单位属于谁」。玩家级事件
 * (`exception` / `economy-dead` / `player-eliminated` / `victory`)的 `subjectId` 是座位号,
 * 用 meta 行 `players[seat]` 映到模型名;单位级 / 点位级事件只能写数值 id,并在每篇开头**明说**
 * 这一信息上限(见 `renderNarrative` 的抬头行)。
 *
 * ── 纯度契约 ──────────────────────────────────────────────────────────────────
 *
 * 渲染函数(`renderReportJson` / `renderReportMarkdown` / `renderNarrative` /
 * `selectRepresentativeMatches` / `summarizeNarrative`)都是纯函数(输入 → 文本 / 选择),不碰
 * fs / 时钟 / 随机;只有薄壳(`writeReportJson` / `writeReportMarkdown` / `writeNarrative` /
 * `readFailureRecords` / `writeReportArtifacts`)落盘或读盘。依赖方向到 `@model-war/schema` /
 * `@model-war/replay` 与 `./ranker.js`,不 import engine / gen(hld §3.2 的拓扑里 `runner → replay`
 * 是一条合法边)。**读回放一律走 `@model-war/replay` 的 `parseReplay` / `readLinesOf`**
 * (hld §7.5:叙事战报与复算链读同一处),不再就地实现第二条行读取。
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseReplay } from "@model-war/replay";
import {
  FAILURE_RECORD_PREFIX,
  type FailureRecord,
  type ReplayEvent,
  type ReplayEventKind,
  type ReplayLine,
  type ReplayMetaLine,
  type RulesetVersion,
} from "@model-war/schema";
import type { RankedEntry, RankPoints } from "./ranker.js";
import type {
  AnchoredStrengthBoard,
  StrengthBoard,
  StrengthEntry,
  StrengthInterval,
} from "./strength.js";
import type { PricingTable } from "./cost-estimate.js";
import {
  percent,
  readArchiveReportOf,
  type ArchiveReport,
  type ReportCacheHitRate,
} from "./archive-report.js";
// 四格合计的语义只有一个家（`report-total.ts`）：归档报告与估算成本都从这里取，不经
// `archive-report.ts` 转手再导出——两条 import 路径迟早会让人以为有两个语义。
import { total, type ReportTotal } from "./report-total.js";

/**
 * 一局入报告的最小集:凭它 + 存档 + 种子即可独立重算这局的名次与得分(hld §8.2)。
 *
 * `seats` / `rankings` / `perMatchScores` 三栏**同序**:下标即座位号(即 `playerIndex`)。
 */
export type SeasonMatchReport = {
  /** 对局目录名 `<comboId>-<map>-s<seedIndex>`(确定性命名)。 */
  readonly matchId: string;
  /** `input.json` 相对赛季根(`root`)的路径,供复算。 */
  readonly inputPath: string;
  /** 组合标识 `c<k>`,与目录名同源。 */
  readonly comboId: string;
  /** 地图在地图池里的下标。 */
  readonly mapIndex: number;
  /** 种子序号(`0..K-1`)。 */
  readonly seedIndex: number;
  /** 地图标识,取自地图池。 */
  readonly map: string;
  /** 写进 `input.json` 的确定性派生种子。 */
  readonly seed: number;
  /** 四个座位上的存档引用,下标即座位号。 */
  readonly seats: readonly [string, string, string, string];
  /** 回放末行 `result.rankings`,下标即座位,值 1 起、可并列。 */
  readonly rankings: readonly [number, number, number, number];
  /** 回放末行 `result.reason`。 */
  readonly reason: string;
  /** 按 `rankPoints` 算出的每座位得分,下标即座位(供复算者不实现 ranker 也能对分)。 */
  readonly perMatchScores: readonly number[];
};

/**
 * 对局问题清单里一条的原因:退出码 2 / 3 的崩溃 / 超时,或退出码 0 的内存压力披露(hld §8.4)。
 *
 * `memory-pressure` 是**正常结果**(exit 0、计入排名),只作披露;前两者参赛了但被剔除。
 */
export type MatchIssueReason = "engine-crash" | "nondeterministic-timeout" | "memory-pressure";

/**
 * 对局问题清单里的一局(hld §8.4)。
 *
 * 被剔除的局(`excludedFromRanking: true`)带退出码与重跑次数;内存披露(`exitCode: 0`、
 * `excludedFromRanking: false`)也落在这里,但**仍计入排名**。
 */
export type MatchIssue = {
  /** 对局目录名。 */
  readonly matchId: string;
  /** `input.json` 相对赛季根(`root`)的路径。 */
  readonly inputPath: string;
  /** 组合标识 `c<k>`。 */
  readonly comboId: string;
  /** 地图在地图池里的下标。 */
  readonly mapIndex: number;
  /** 种子序号。 */
  readonly seedIndex: number;
  /** 地图标识。 */
  readonly map: string;
  /** 该局派生种子。 */
  readonly seed: number;
  /** 稳定原因标签(供渲染与统计)。 */
  readonly reason: MatchIssueReason;
  /** 观察到的退出码;被信号杀为 `null`。 */
  readonly exitCode: number | null;
  /** 重跑次数(首发 1 + 重跑 1 ⇒ 1)。 */
  readonly rerunCount: number;
  /** 是否已排除出排名(剔除的失败局 = `true`;内存披露 = `false`)。 */
  readonly excludedFromRanking: boolean;
};

/**
 * 赛季报告「参赛模型的生成侧统计」的一行：一个参赛档。
 *
 * 读数**原样搬自**归档报告的逐档解析（`ArchiveReport` 的 `totals` / `cacheHitRate` /
 * `steps.stats`），不在这里重算：两条报告路径各写一份 token 归一，迟早在「同一指标的备选来源
 * 要不要相加」这类问题上分叉。缺读数一律 `null`，**绝不补 0**（与归档报告同一套缺失语义）。
 */
export type ModelGenerationStat = {
  /** 参赛档引用 `archive/<slug>/<runId>`，与排名表的 `player` 同键。 */
  readonly archive: string;
  /** 模型 slug（存档目录名），供不读排名表的人直接用。 */
  readonly model: string;
  readonly runId: string;
  /** `unreadable` = 这一档的归档读不出：留占位行，不伪造读数。 */
  readonly state: "recorded" | "unreadable";
  /** 步数（过程记录条数）；旧档没有过程记录 = `null`，不是 0 步。 */
  readonly steps: number | null;
  /** 会话总墙钟 = `max(atMs + sendMs + harnessMs)`（毫秒）；旧档 `null`。 */
  readonly sessionWallClockMs: number | null;
  /** 模型请求耗时：逐轮 `sendMs` 的四格合计。 */
  readonly sendMs: ReportTotal | null;
  /** 沙箱耗时：逐步 `harnessMs` 的四格合计（期望轮数 = 过程记录条数）；旧档 `null`。 */
  readonly harnessMs: ReportTotal | null;
  /** 输入 token（四格合计）。 */
  readonly input: ReportTotal | null;
  /** 输出 token（四格合计）。 */
  readonly output: ReportTotal | null;
  /** 缓存命中率（分母单列的四格口径）。 */
  readonly cacheHitRate: ReportCacheHitRate | null;
  /**
   * 生成起点（会话起点的绝对 ISO 时刻）。
   * 归档里没有这一格（旧档）= `null`，渲染为「未记录」：不拿 `generatedAt` 顶替，
   * 那是冻档时刻，与「何时开始」是两件事。
   */
  readonly startedAt: string | null;
  /** 渠道自报标价（整数微美元）的四格合计，与 `report.totals` 里那一格同形。归档里没有金额
   * （渠道没报 / 旧档）= 同形的全空小计（`value` 与 `recordedTotal` 皆 `null`），不估、不补 0。
   * `null` 只出现在这一档读不出的占位行（`state: "unreadable"`：连归档都没读出来）。
   */
  readonly costMicroUsd: ReportTotal | null;
  /**
   * 按外部单价表算的**估算**成本（整数微美元，四格合计），与 `costMicroUsd` 并列、**不相加**。
   *
   * **跑这一季时没给单价表，这一格就不存在**（不是 `null`）：`report.json` 里连键都不出现，
   * 那一列也整个不渲染，不凭空造金额。给了表但模型不在表里 = 同形的全空小计（`value` 与
   * `recordedTotal` 皆 `null`），渲染成「—」：不猜、不拿其他模型的价兜底。给了表却读不出这一档
   * （占位行）时是 `null`——「给过表、这一档不知道」与「这一跑没有表」是两件事。
   */
  readonly estimatedCostMicroUsd?: ReportTotal | null;
};

/**
 * `report.json` 的完整形状(可复算性全押在这里,hld §8.2)。
 *
 * `matches` 只含成功局(码 0);被剔除的失败局见 `matchIssues`(不在此、不计入均分分母)。
 */
export type SeasonReport = {
  /** 赛季运行标识,与产物目录名同源。 */
  readonly runId: string;
  /** 赛季唯一规则版本(报告标注)。 */
  readonly ruleset: RulesetVersion;
  /** 赛季主种子,复算每局种子要靠它。 */
  readonly masterSeed: string;
  /** 名次积分表,取自赛季配置(缺省 `[3,2,1,0]`)。 */
  readonly rankPoints: RankPoints;
  /** 成功局(码 0),按 `(combo, mapIndex, seedIndex)` 确定序。 */
  readonly matches: readonly SeasonMatchReport[];
  /** `rankSeason` 的输出原样:每模型赛季总分 / 有效局数 / 对局均分 / 排名(报告的**参考列**)。 */
  readonly standings: readonly RankedEntry[];
  /**
   * 强度主榜(`rankByStrength` 的输出 + 算法标识 + 重抽样次数):报告的主榜。
   *
   * 与 `standings` **并列、互不校准**:强度分是模型输出(附按局重抽样得到的区间,区间重叠的
   * 相邻名次标成「分不出来」),对局均分是名次积分记账。两个口径冲突时都留在报告里,不调和。
   */
  readonly strength: StrengthBoard;
  /**
   * 锚定强度段(`anchoredStrengthBoardOf` 的输出):锚阵容冻结后,加新模型不改锚内成员读数。
   *
   * **赛季配置给了 `anchorRoster` 时才有这一段**(同 `pricing` 的纪律:缺席即不落键),
   * 与 `strength` 并列、互不校准:一个是整季相对强弱,一个是锚在冻结阵容上的可比指数。
   */
  readonly anchoredStrength?: AnchoredStrengthBoard;
  /**
   * 参赛模型的生成侧统计，行序沿 `standings`（便于与排名对照）。
   *
   * `report.md` 的那张表与这里**同一份数据**：一套读数、两个面。
   */
  readonly generationStats: readonly ModelGenerationStat[];
  /**
   * 这一季报告用的**外部单价表**（估算成本的取证：哪份目录、哪一时点的价）。
   *
   * **没给 `--pricing` 时这一格不存在**（不是 `null`）：`report.json` 里连键都不出现，报告也不
   * 出估算列，不凭空造金额。给了表就把来源与抓取时刻记在这里一处，逐档只记命中的条目与四格
   * 合计——与归档报告同一个口径。
   */
  readonly pricing?: { readonly source: string; readonly retrievedAt: string };
  /** gen 侧 `failed-<runId>.json` 的机器可读字段(校验失败名单;由 `readFailureRecords` 读盘填充)。 */
  readonly validationFailures: readonly FailureRecord[];
  /** §8.4 的崩溃 / 超时 / 内存披露(对局问题清单)。 */
  readonly matchIssues: readonly MatchIssue[];
};

/**
 * 把报告对象渲染成 `report.json` 的文本(纯函数:同输入恒同输出)。
 *
 * 采用 `JSON.stringify(report, null, 2)` + 末尾换行(与 gen 的 `writeFailureRecord` 同款,
 * 也保证并发与串行产出逐字节相同)。
 */
export const renderReportJson = (report: SeasonReport): string =>
  `${JSON.stringify(report, null, 2)}\n`;

/** 薄壳:确保父目录存在后把渲染结果写盘(`report.json`)。 */
export const writeReportJson = (filePath: string, report: SeasonReport): void => {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, renderReportJson(report), "utf8");
};

/** 统一落盘:建父目录 + utf8 写文本(所有 Markdown 产物共用一处写盘纪律)。 */
const writeTextFile = (filePath: string, text: string): void => {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, text, "utf8");
};

// ─────────────────────────────────────────────────────────────────────────────
// 叙事战报:narrative/<对局>.md(只消费 events)
// ─────────────────────────────────────────────────────────────────────────────

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * 事件的定序步号(与 `packages/engine/src/processor/events.ts` 的 `STEP_OF` 同源,hld §4.3)。
 *
 * 回放里的 `events` 已按它排好;叙事**重新按它排序**只为让输出只依赖事件的**集合**,不依赖文件
 * 行序或 `events` 数组的书写序——「叙事是 events 的纯函数」在机器上就是这条(同集合同输出)。
 */
const EVENT_STEP: Record<ReplayEventKind, number> = {
  exception: 0,
  "first-contact": 2,
  "unit-destroyed": 3,
  "site-captured": 4,
  "economy-dead": 4,
  "player-eliminated": 5,
  victory: 5,
};

/** 一条落在时间线上的事件(带它所属的 tick 与在该 tick `events[]` 里的下标,后者作稳定兜底)。 */
type TimelineEntry = {
  readonly tick: number;
  readonly index: number;
  readonly event: ReplayEvent;
};

/** 七种事件的中文文案。座位号经 `seatModel` 映到模型名;单位级 / 点位级只给数值 id。 */
const describeEvent = (event: ReplayEvent, seatModel: (seat: number) => string): string => {
  switch (event.kind) {
    case "exception":
      return `${seatModel(event.subjectId)} 异常出局`;
    case "first-contact":
      return `首触 · 单位 #${event.subjectId}`;
    case "unit-destroyed":
      return `单位 #${event.subjectId} 阵亡`;
    case "site-captured":
      return `点位 #${event.subjectId} 易主`;
    case "economy-dead":
      return `${seatModel(event.subjectId)} 经济死亡`;
    case "player-eliminated":
      return `${seatModel(event.subjectId)} 出局`;
    case "victory":
      return `${seatModel(event.subjectId)} 获胜`;
  }
};

/**
 * 把一份回放的**行集**渲染成一篇叙事战报(纯函数:同集合同文本)。
 *
 * 抬头行明说「只读 `events` 流」这一信息上限:`ReplayEvent` 只有 `{kind, subjectId}`,tick 行是
 * 结算后状态,故不回溯状态就补不出单位 / 点位的属主与兵种。座位级事件用 meta 行 `players[seat]`
 * 映到模型名;单位级 / 点位级只能写数值 id。
 *
 * 排序键 = `(tick, STEP_OF(kind), subjectId, kind, 下标)`(见 `EVENT_STEP`),于是反转 `events`
 * 或打乱行序都不改变输出——输出只由事件集合决定,不依赖文件行序。
 */
export const renderNarrative = (lines: readonly ReplayLine[]): string => {
  const meta = lines.find((line): line is ReplayMetaLine => line.type === "meta");
  const players = meta?.players ?? [];
  const seatModel = (seat: number): string =>
    players.find((player) => player.seat === seat)?.model ?? `座位 #${seat}`;

  const timeline: readonly TimelineEntry[] = lines
    .flatMap((line): readonly TimelineEntry[] =>
      line.type === "tick"
        ? line.events.map((event, index) => ({ tick: line.tick, index, event }))
        : [],
    )
    .sort(
      (left, right) =>
        left.tick - right.tick ||
        EVENT_STEP[left.event.kind] - EVENT_STEP[right.event.kind] ||
        left.event.subjectId - right.event.subjectId ||
        left.event.kind.localeCompare(right.event.kind) ||
        left.index - right.index,
    );

  const roster = players.map((player) => player.model);
  const out: string[] = [];
  out.push(roster.length === 0 ? "# 叙事战报" : `# 叙事战报:${roster.join(" / ")}`, "");
  out.push("本叙事**只读回放的 `events` 流**,不回溯任何 tick 状态(不重解析 `units` / `sites`)。");
  out.push("");
  out.push(
    "因此单位级 / 点位级事件只带数值 id——「这个单位属于哪个模型、什么兵种」是状态里的信息,这里刻意不读。",
  );
  out.push("");
  if (meta !== undefined) {
    out.push(`- 规则版本:\`${meta.ruleset}\``);
    out.push(`- 回放种子:\`${meta.seed}\``);
    out.push(`- 参赛者:${roster.length === 0 ? "(meta 未列名册)" : roster.join(" / ")}`);
    out.push("");
  }
  out.push("## 事件时间线", "");
  if (timeline.length === 0) {
    out.push("- (本局无事件)");
  } else {
    for (const { tick, event } of timeline) {
      out.push(`- \`t${tick}\` ${describeEvent(event, seatModel)}`);
    }
  }
  out.push("");
  return out.join("\n");
};

/** 薄壳:确保父目录存在后把渲染结果写盘(`narrative/<对局>.md`)。 */
export const writeNarrative = (filePath: string, lines: readonly ReplayLine[]): void => {
  writeTextFile(filePath, renderNarrative(lines));
};

/** 对一篇叙事文本做单行摘要:取前三条时间线,标注总数(供 report.md 的「代表性对局叙事」节)。 */
export const summarizeNarrative = (narrative: string): string => {
  const bullets = narrative
    .split("\n")
    .filter((line) => line.startsWith("- `t"))
    .map((line) => line.replace(/^- `/, "").replace("`", ""));
  if (bullets.length === 0) {
    return "本局无事件。";
  }
  const shown = bullets.slice(0, 3);
  const tail = bullets.length > shown.length ? `(共 ${bullets.length} 条事件)` : "";
  return `${shown.join(";")}${tail}`;
};

/**
 * 代表性对局的选择(纯函数,挑法写死):按名次表逐模型取它**名次最好**的一局,去重后取前
 * `limit` 篇。名次表已按均分降序,故输出对同一份报告是确定的。
 */
export const selectRepresentativeMatches = (report: SeasonReport, limit = 3): readonly string[] => {
  const selected: string[] = [];
  for (const entry of report.standings) {
    if (selected.length >= limit) {
      break;
    }
    let bestMatchId: string | undefined;
    let bestRank = Number.POSITIVE_INFINITY;
    for (const match of report.matches) {
      const seat = match.seats.indexOf(entry.player);
      if (seat < 0) {
        continue;
      }
      const rank = match.rankings[seat];
      if (rank === undefined) {
        continue;
      }
      if (rank < bestRank) {
        bestRank = rank;
        bestMatchId = match.matchId;
      }
    }
    if (bestMatchId !== undefined && !selected.includes(bestMatchId)) {
      selected.push(bestMatchId);
    }
  }
  return selected;
};

/**
 * 尝试读一份回放(供被剔除的局用):坏行 / 缺文件 / 被截断都返回 `undefined`,不抛。
 *
 * 正常路径(成功局)直接用 `parseReplay` 并让它抛 `ReplayReadError`;这里只用于**被剔除的局**
 * ——它们可能根本没写出回放,或只留下半截文件,此时叙事退化成「本局被排除」的说明即可,
 * 不该让一份坏回放拖垮整份报告。
 */
const tryParseReplay = (filePath: string): readonly ReplayLine[] | undefined => {
  try {
    return parseReplay(filePath);
  } catch {
    return undefined;
  }
};

/**
 * 被剔除出排名的一局的叙事战报(纯函数)。
 *
 * 有可用回放(哪怕是崩溃前写下的部分 tick 行)就把时间线附上;没有则说明本局被排除的原因与
 * 退出码。**每一局都有一篇 `narrative/<对局>.md`**(hld §8.3),故这个退化分支不是可选项。
 */
export const renderExcludedNarrative = (
  issue: MatchIssue,
  partialReplay?: readonly ReplayLine[],
): string => {
  const reason = reasonLabelOf(issue.reason);
  const exitCode = issue.exitCode === null ? "被信号终止(null)" : String(issue.exitCode);
  if (partialReplay === undefined || partialReplay.length === 0) {
    return [
      `# 叙事战报:${issue.matchId}(已排除出排名)`,
      "",
      `本局被**排除出排名**:${reason},退出码 ${exitCode},重跑 ${issue.rerunCount} 次。`,
      "",
      "本局没有可用的回放(崩溃 / 不确定超时的局通常不产出回放),故无事件时间线。",
      "",
    ].join("\n");
  }
  return renderNarrative(partialReplay).replace("# 叙事战报", `# 叙事战报(已排除出排名:${reason})`);
};

// ─────────────────────────────────────────────────────────────────────────────
// report.md:排名 + 代表性叙事 + 两份失败名单 + 规则版本标注
// ─────────────────────────────────────────────────────────────────────────────

/** report.md 的输入:报告本身 + 已选好的代表性对局(带摘要),只引用 `narrative/<对局>.md`。 */
export type ReportMarkdownInput = {
  readonly report: SeasonReport;
  readonly representatives: readonly { readonly matchId: string; readonly summary: string }[];
};

/** Markdown 表格单元格转义(照 `packages/tools/src/generate/rules-value-table.ts` 的 `tableCell`)。 */
const tableCell = (value: string): string => value.replaceAll("|", "\\|");

/** 分数渲染:去掉浮点噪声,整数不带小数位,否则两位(均分可能是 1.5 / 2.33…)。 */
const formatScore = (value: number): string => {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
};

/** 区间单元格:`[下界, 上界]`;两端为 `null`(零局者)写「—」,不写「[0, 0]」。 */
const renderIntervalCell = (interval: StrengthInterval): string =>
  interval.lower === null || interval.upper === null
    ? "—"
    : `[${formatScore(interval.lower)}, ${formatScore(interval.upper)}]`;

/**
 * 「与下一名」单元格:区间重叠就写「分不出来」,其余(含末行)写「—」。
 *
 * 「—」同时盖住「分得出来」与「没有下一名」两种情形——这一列的作用是让「先后说不出口」
 * 跳出来,不是给每一行都下结论。
 */
const indistinguishableCellOf = (entry: StrengthEntry): string =>
  entry.nextIndistinguishable ? "分不出来" : "—";

/** 存档引用 `archive/<slug>/<runId>` → 可读的 `<slug>`;不是该形态则原样返回。 */
const modelLabelOf = (player: string): string => {
  const parts = player.split("/");
  return parts[0] === "archive" && parts[1] !== undefined ? parts[1] : player;
};

/** `对局问题清单` 的稳定原因标签 → 中文。 */
const reasonLabelOf = (reason: MatchIssueReason): string => {
  switch (reason) {
    case "engine-crash":
      return "引擎崩溃";
    case "nondeterministic-timeout":
      return "不确定超时";
    case "memory-pressure":
      return "内存压力";
  }
};

/** 布尔 → 「是」/「否」(照 selfproof report 的 `yn` 形态)。 */
const yn = (value: boolean): string => (value ? "是" : "否");

// ─────────────────────────────────────────────────────────────────────────────
// 生成侧统计：从归档报告的逐档解析结果里搬读数（不重算 token，不重归一）
// ─────────────────────────────────────────────────────────────────────────────

/** 四格合计的一格：覆盖完整写值；只记到一部分写小计与覆盖轮数；一格都没记到写 `—`（不补 0）。 */
const renderTotalCell = (reading: ReportTotal | null): string => {
  if (reading === null) return "—";
  if (reading.value !== null) return String(reading.value);
  if (reading.recordedTotal === null) return "—";
  return `≈${reading.recordedTotal}（已记 ${reading.recordedRounds}/${reading.expectedRounds} 轮）`;
};

/** 命中率一格：同 `renderTotalCell` 的覆盖口径（分子分母都记到的轮才计入）。 */
const renderHitRateCell = (reading: ReportCacheHitRate | null): string => {
  if (reading === null) return "—";
  if (reading.value !== null) return percent(reading.value);
  if (reading.recordedValue === null) return "—";
  return `≈${percent(reading.recordedValue)}（已记 ${reading.recordedRounds}/${reading.expectedRounds} 轮）`;
};

/** 一个参赛档 → 一行统计。`total` / `percent` / `totals` / `cacheHitRate` 全部复用归档报告那份。 */
const generationStatOf = (archiveRef: string, report: ArchiveReport): ModelGenerationStat => {
  const entries = report.steps?.entries ?? [];
  return {
    archive: archiveRef,
    model: report.model,
    runId: report.runId,
    state: "recorded",
    steps: report.steps?.stats.steps ?? null,
    sessionWallClockMs: report.steps?.stats.sessionWallClockMs ?? null,
    sendMs: report.totals.sendMs,
    // 沙箱耗时没有现成的跨步合计（归档报告只出逐步与分位），故按同一个四格语义加总：
    // 期望轮数 = 过程记录条数，记不全时 `value` 仍是 null。
    harnessMs:
      report.steps === null
        ? null
        : total(
            entries.map((entry) => entry.harnessMs),
            entries.length,
          ),
    input: report.totals.input,
    output: report.totals.output,
    cacheHitRate: report.cacheHitRate,
    // 生成起点是报告**顶层**的档级时刻，和 `generatedAt` 同类——不属按形状版本分派的那张表
    // （`ReportArchiveShape`）。没有这一格（旧档、失败记录）= `null`，不拿 `generatedAt` 顶替：
    // 那是冻档时刻，答不了「何时开始」。
    startedAt: report.startedAt,
    // 金额那一格恒在 `totals` 里（渠道没报 = 同形的全空小计，`value` 为 `null`，不是 0）。
    costMicroUsd: report.totals.costMicroUsd,
    // 估算只在给了单价表时存在（`report.estimate === undefined` = 这一跑没给表，这一格就不出现）：
    // 与上面那一格**并列、不相加**。两者都是整数微美元，但一个是渠道自报、一个是按目录价重算的估算。
    ...(report.estimate === undefined
      ? {}
      : { estimatedCostMicroUsd: report.estimate.costMicroUsd }),
  };
};

/**
 * 读不到的参赛档：留一行占位，不丢行、不伪造读数。
 *
 * 字段全 `null` 而不是 0：意思是「这一档的生成侧读数未知」。估算那一格跟着**这一跑给没给表**
 * 走：没给表就整格不存在（与别的档同形），给了表才是 `null`（给过表、这一档读不出）。
 */
const unreadableStatOf = (archiveRef: string, priced: boolean): ModelGenerationStat => ({
  archive: archiveRef,
  model: modelLabelOf(archiveRef),
  runId: archiveRef.split("/").at(-1) ?? "",
  state: "unreadable",
  steps: null,
  sessionWallClockMs: null,
  sendMs: null,
  harnessMs: null,
  input: null,
  output: null,
  cacheHitRate: null,
  startedAt: null,
  costMicroUsd: null,
  ...(priced ? { estimatedCostMicroUsd: null } : {}),
});

/**
 * 按给定顺序读参赛档的生成侧统计。
 *
 * 每个引用走 `readArchiveReportOf`（与 `modelwar report` 同一条逐档解析），因此 token 归一、
 * 缓存命中率、四格合计全是那一份的口径——本模块只搬读数与渲染。
 */
export const readGenerationStats = (
  root: string,
  participants: readonly string[],
  /** 外部单价表：给了就多一列估算（与渠道自报那一列并列，不相加）；不给就没有那一列。 */
  pricing?: PricingTable,
): readonly ModelGenerationStat[] =>
  participants.map((archiveRef) => {
    const report = readArchiveReportOf(root, archiveRef, pricing);
    return report === null
      ? unreadableStatOf(archiveRef, pricing !== undefined)
      : generationStatOf(archiveRef, report);
  });

/**
 * 渲染 `report.md`(纯函数:同输入恒同输出)。
 *
 * 结构:抬头(规则版本 / 主种子 / 名次积分表 / 计数)+ 口径声明 + **强度主榜**(参考列是
 * 对局均分)+ **生成侧统计表** + 代表性对局叙事 + **校验失败名单** + **对局问题清单**。
 * 两份失败**分两节、绝不合并**;每条都带回到来源记录的指针。
 *
 * 生成侧统计表与 `report.json` 的 `generationStats` 是同一份数据:读数从归档报告的逐档解析
 * 里搬来(不在这里重算 token),缺一块就写占位——旧档没会话起点、渠道没报金额时这张表照样能
 * 渲染完整,新字段进档后自动有值。
 *
 * 口径:主榜是**强度分与区间**(模型的输出),参考列是**对局均分**(名次积分记账),两者
 * 并列展示、互不校准。报告**必须**写明「强度分是模型输出,不是实测名次」——这与旧版相反:
 * 旧版的口径是「反例词一律不许出现」,现在是「这句声明必须出现」(见 `reporter.test.ts`)。
 * 允许出现「区间」「模型输出」这类措辞;不允许的是把模型输出说成实测名次。
 */
export const renderReportMarkdown = (input: ReportMarkdownInput): string => {
  const { report, representatives } = input;
  const out: string[] = [];

  out.push(`# 赛季报告 · 规则版本 \`${report.ruleset}\``, "");

  const excluded = report.matchIssues.filter((issue) => issue.excludedFromRanking).length;
  out.push(`- 运行标识:\`${report.runId}\``);
  out.push(`- 规则版本:\`${report.ruleset}\``);
  out.push(`- 赛季主种子:\`${report.masterSeed}\``);
  out.push(`- 名次积分表:${report.rankPoints.map((points) => String(points)).join(" / ")}`);
  out.push(`- 成功对局:${report.matches.length} 局`);
  out.push(`- 对局问题:${report.matchIssues.length} 条(其中排除出排名 ${excluded} 条)`);
  out.push(`- 校验失败:${report.validationFailures.length} 条`);
  out.push("");
  out.push("> 口径:强度分是模型输出,不是实测名次;参考列的对局均分是另一套口径(名次积分记账),");
  out.push("> 两者并列展示、互不校准。参与局数为 0 的档没有证据,强度分与区间留「—」,不按 0 计。");
  out.push("");

  // ── 强度主榜(主榜)+ 对局均分(参考列) ──
  out.push("## 排名", "");
  const intervalLabel = "95% 区间";
  out.push(
    `> 强度分由整季的四人局拟合而来:每局按名次分层,每层在剩余者上做一次 softmax` +
      `(方法标识 \`${report.strength.method}\`),再用**按局重抽样**(${report.strength.bootstrapSamples} 次)` +
      `给出 ${intervalLabel}。`,
  );
  out.push(
    "> 相邻两行的区间重叠时,「与下一名」一列写「分不出来」——那正是「这两名的先后说不出口」。",
  );
  // 参考列的四个格名逐个点名，读者才对得上表头；「每一格都取自 `standings`」是这一列的
  // 承诺（下面填格子时按这句办）。
  out.push(
    "> 参考列(均分名次 / 赛季总分 / 有效局数 / 对局均分)逐格取自名次积分记账(`standings`)," +
      "与强度分**不调和**:",
  );
  out.push("> 两个口径不一致时并列写在这里,哪个更说明问题由读者判断。", "");
  if (report.strength.entries.length === 0) {
    out.push("本节为空:没有可展示的名次。", "");
  } else {
    out.push(
      `| 强度名次 | 模型 | 强度分 | ${intervalLabel} | 与下一名 | 均分名次 | 赛季总分 | 有效局数 | 对局均分 |`,
    );
    out.push("| ---: | --- | ---: | --- | --- | ---: | ---: | ---: | ---: |");
    const reference = new Map(report.standings.map((entry) => [entry.player, entry]));
    for (const entry of report.strength.entries) {
      // 参与局数 0 = 没有证据:名次、强度分、区间三格留白（不按 0 分、也不假装场平均是算出来的）。
      const evidenced = entry.matchesPlayed > 0;
      const during = reference.get(entry.player);
      // 参考列的**每一格**都取自 `standings`（该口径自己的记账）：「有效局数」是
      // `countedMatches`，不是强度段的 `matchesPlayed`——后者是同局相关性的重抽样分母，
      // 名字像、含义不同，拿它填这一格就等于让一列自称同源却混了两个口径。
      out.push(
        `| ${evidenced ? entry.rank : "—"} | ${tableCell(modelLabelOf(entry.player))} | ` +
          `${evidenced ? formatScore(entry.strength) : "—"} | ` +
          `${renderIntervalCell(entry.interval)} | ${indistinguishableCellOf(entry)} | ` +
          `${during === undefined ? "—" : during.rank} | ` +
          `${during === undefined ? "—" : formatScore(during.totalPoints)} | ` +
          `${during === undefined ? "—" : during.countedMatches} | ` +
          `${during === undefined ? "—" : formatScore(during.averagePoints)} |`,
      );
    }
    out.push("");
    const noEvidence = report.strength.entries.filter((entry) => entry.matchesPlayed === 0);
    if (noEvidence.length > 0) {
      out.push(
        `- 本季一局都没打的档(强度分与区间留「—」):${noEvidence
          .map((entry) => `\`${entry.player}\``)
          .join("、")}`,
        "",
      );
    }
  }

  // ── 战力指数(锚定强度,仅赛季配置钉了冻结锚阵容时才有这一节):与强度主榜同一套拟合,锚内子集 + 冻结中心 ──
  if (report.anchoredStrength !== undefined) {
    const board = report.anchoredStrength;
    out.push("## 战力指数（锚定强度，冻结锚阵容）", "");
    out.push(
      `> 锚阵容 ${board.anchors.length} 名:` +
        board.anchors.map((player) => `\`${modelLabelOf(player)}\``).join("、") +
        "。锚内成员只用四人全在锚内的对局拟合并按锚均值中心化,锚外成员只用对阵锚的对局单独估、锚参数钉死;" +
        "新增模型不改变锚内成员的读数。战力指数 = 锚定期望名次积分 × 1000 取整,区间同尺度。" +
        `(方法标识 \`${board.method}\`,按局重抽样 ${board.bootstrapSamples} 次)。`,
      "",
      `| 战力名次 | 模型 | 战力指数 | ${intervalLabel} | 拟合局数 |`,
      "| ---: | --- | ---: | --- | ---: |",
    );
    for (const entry of board.entries) {
      // 与主榜同一条纪律:拟合局数 0 = 没有证据,名次与指数留白,不冒充场平均。
      const evidenced = entry.matchesPlayed > 0;
      const powerInterval =
        entry.interval.lower === null || entry.interval.upper === null
          ? "—"
          : `[${Math.round(entry.interval.lower * 1000)}, ${Math.round(entry.interval.upper * 1000)}]`;
      out.push(
        `| ${evidenced ? entry.rank : "—"} | ${tableCell(modelLabelOf(entry.player))} | ` +
          `${evidenced ? Math.round(entry.strength * 1000) : "—"} | ${powerInterval} | ${entry.matchesPlayed} |`,
      );
    }
    out.push("");
  }

  // ── 生成侧统计(逐档:步数 / 耗时 / token / 命中率 / 生成起点 / 金额) ──
  out.push("## 参赛模型的生成侧统计", "");
  out.push(
    "> 数据来源:各参赛档的 `meta.json` 与 `generationLog`,与 `modelwar report` **同一条解析路径**",
  );
  out.push("> (同一份 token 归一与同一套四格合计),与归档报告口径不一致时以归档报告为准。");
  out.push(
    "> 行序沿上面的排名表。耗时单位毫秒。「未记录」= 归档里没有这一格(旧档没有会话起点);" +
      "「—」= 这一格没有读数(不补 0);「≈小计(已记轮数/应记轮数)」= 覆盖不全。",
    "",
  );
  /**
   * 金额**两列**：渠道自报（按目录价）与按外部单价表算的估算。两种口径分列、不相加：
   * 「有自报就显示自报」不等于把估算藏起来——并列时估算就是对照值。没给单价表时估算那一列
   * 整个不出现（不留一列恒空的「—」）。
   */
  const pricing = report.pricing;
  if (pricing !== undefined)
    out.push(
      `> 金额两列口径不同、**不相加**：\`渠道标价\` 是渠道按目录价自报的金额，\`估算\` 是按外部单价表（来源：\`${pricing.source}\`；取得：${pricing.retrievedAt}）逐类计价（未缓存输入 / 缓存读 / 缓存写 / 输出）的估算，与 \`modelwar report --pricing\` 同一份判据。`,
      "> 估算只算归档里**存在**的收敛记录：失败档、探活与重试的请求不在其中，因此与渠道后台的账单/用量天然存在差额，不据此对账；它也不参与排名、均分与命中率。",
      "",
    );
  if (report.generationStats.length === 0) {
    out.push("本节为空:没有可展示的生成侧读数。", "");
  } else {
    const estimateHeader = pricing === undefined ? "" : " 估算(微美元) |";
    const estimateRule = pricing === undefined ? "" : " ---: |";
    out.push(
      "| 模型 | 步数 | 墙钟 | 模型请求耗时 | 沙箱耗时 | 输入 | 输出 | 缓存命中率 | 生成起点 | 渠道标价(微美元) |" +
        estimateHeader,
    );
    out.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | ---: |" + estimateRule);
    for (const stat of report.generationStats) {
      out.push(
        `| ${tableCell(stat.model)} | ${stat.steps ?? "—"} | ${stat.sessionWallClockMs ?? "—"} | ` +
          `${renderTotalCell(stat.sendMs)} | ${renderTotalCell(stat.harnessMs)} | ` +
          `${renderTotalCell(stat.input)} | ${renderTotalCell(stat.output)} | ` +
          `${renderHitRateCell(stat.cacheHitRate)} | ${stat.startedAt ?? "未记录"} | ` +
          `${renderTotalCell(stat.costMicroUsd)} |` +
          (pricing === undefined
            ? ""
            : ` ${renderTotalCell(stat.estimatedCostMicroUsd ?? null)} |`),
      );
    }
    out.push("");
    const unreadable = report.generationStats.filter((stat) => stat.state === "unreadable");
    if (unreadable.length > 0) {
      out.push(
        `- 读不出、只留占位行的档(不伪造读数):${unreadable
          .map((stat) => `\`${stat.archive}\``)
          .join("、")}`,
        "",
      );
    }
  }

  // ── 代表性对局叙事 ──
  out.push("## 代表性对局叙事", "");
  if (representatives.length === 0) {
    out.push("本节为空:没有可引用的对局叙事。", "");
  } else {
    for (const { matchId, summary } of representatives) {
      out.push(`- [${matchId}](narrative/${matchId}.md) — ${summary}`);
    }
    out.push("");
    out.push(`(每局都生成了叙事战报,见 \`narrative/\` 目录;上面只引用代表性几篇。)`);
    out.push("");
  }

  // ── 校验失败名单(本季没参赛的模型;来源 = gen 侧 failed-<runId>.json) ──
  out.push("## 校验失败名单", "");
  out.push(
    "> 来源:gen 侧 `archive/<slug>/failed-<runId>.json`,**只列本季未参赛的模型**。这些模型没通过",
  );
  out.push("> 静态校验 / 传输耗尽,**没有参赛资格**,与下面的「对局问题清单」是两回事。", "");
  if (report.validationFailures.length === 0) {
    out.push("本节为空:没有模型在校验阶段失败。", "");
  } else {
    out.push("| 模型 | 版本 | 分类 | 已收敛轮数 | 说明 | 记录 |");
    out.push("| --- | --- | --- | --- | --- | --- |");
    for (const record of report.validationFailures) {
      const pointer = `archive/${record.model}/${FAILURE_RECORD_PREFIX}${record.runId}.json`;
      out.push(
        `| ${tableCell(record.model)} | ${tableCell(record.modelVersion)} | ` +
          `${record.classification} | ${record.protocolRounds} | ` +
          `${tableCell(record.message)} | \`${pointer}\` |`,
      );
    }
    out.push("");
  }

  // ── 对局问题清单(参赛了但被剔除 / 需披露;来源 = §8.4 执行期异常) ──
  out.push("## 对局问题清单", "");
  out.push("> 来源:§8.4 执行期披露。引擎崩溃 / 不确定超时**参赛了但被排除出排名**;");
  out.push("> 内存压力是**正常结果**(退出码 0),只披露、仍计入排名。", "");
  if (report.matchIssues.length === 0) {
    out.push("本节为空:没有对局出现崩溃 / 超时 / 内存披露。", "");
  } else {
    out.push("| 对局 | 地图 | 种子 | 原因 | 退出码 | 重跑 | 排除出排名 | 输入 |");
    out.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const issue of report.matchIssues) {
      const exitCode = issue.exitCode === null ? "—" : String(issue.exitCode);
      out.push(
        `| ${tableCell(issue.matchId)} | ${tableCell(issue.map)} | ${issue.seed} | ` +
          `${reasonLabelOf(issue.reason)} | ${exitCode} | ${issue.rerunCount} | ` +
          `${yn(issue.excludedFromRanking)} | \`${issue.inputPath}\` |`,
      );
    }
    out.push("");
  }

  return out.join("\n");
};

/** 薄壳:确保父目录存在后把渲染结果写盘(`report.md`)。 */
export const writeReportMarkdown = (filePath: string, input: ReportMarkdownInput): void => {
  writeTextFile(filePath, renderReportMarkdown(input));
};

/**
 * 只补算一份**已有**赛季报告的生成侧估算,就地写回 `report.json` 与同目录 `report.md`。
 *
 * 为什么有这条路:`run` 的报告组装埋在整季执行末尾——就算每一局都命中断点续跑、不真的重打,
 * 它仍要逐局整读回放做续跑判据、整季重拟合两个强度口径(重抽样)、整季重读回放重写叙事,
 * 慢的从来不是对局本身。补算估算只需要两样输入:旧报告里每档的归档引用,与归档 `generationLog`
 * 的逐轮用量,所以这里只做这一件事:重读生成侧统计并把单价表取证写回,其余字段逐字保留。
 *
 * `report.md` 跟着重写(生成侧统计表在里面),但 `narrative/*.md` 不动:叙事与估算无关,
 * 代表性对局的摘要直接读已落盘的叙事文件,不为此重读一遍回放。
 * 没给表时与整季跑同一语义:整格缺席——旧报告若带着取证,这里一并摘掉。
 */
export const backfillSeasonReportEstimates = (
  root: string,
  reportPath: string,
  pricing: PricingTable | undefined,
): SeasonReport => {
  const report: SeasonReport = JSON.parse(readFileSync(reportPath, "utf8"));
  const updated: SeasonReport = {
    runId: report.runId,
    ruleset: report.ruleset,
    masterSeed: report.masterSeed,
    rankPoints: report.rankPoints,
    matches: report.matches,
    standings: report.standings,
    strength: report.strength,
    ...(report.anchoredStrength === undefined ? {} : { anchoredStrength: report.anchoredStrength }),
    generationStats: readGenerationStats(
      root,
      report.generationStats.map((entry) => entry.archive),
      pricing,
    ),
    ...(pricing === undefined
      ? {}
      : { pricing: { source: pricing.source, retrievedAt: pricing.retrievedAt } }),
    validationFailures: report.validationFailures,
    matchIssues: report.matchIssues,
  };
  writeReportJson(reportPath, updated);
  const outputDir = dirname(reportPath);
  const representatives = selectRepresentativeMatches(updated).map((matchId) => ({
    matchId,
    summary: summarizeNarrative(readTextFileOrEmpty(join(outputDir, "narrative", `${matchId}.md`))),
  }));
  writeTextFile(
    join(outputDir, "report.md"),
    renderReportMarkdown({ report: updated, representatives }),
  );
  return updated;
};

/** 读一份已落盘叙事的全文;读不到当空摘要(与整季路径的 `narratives.get(...) ?? ""` 同一降级)。 */
const readTextFileOrEmpty = (filePath: string): string => {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
};

/**
 * 扫 `archive/<slug>/failed-*.json` 读出校验失败名单(本季没拿到参赛资格)。
 *
 * 只按文件名前缀 `failed-` 与目录结构找记录,**不猜 runId**:赛季的 runId 与 gen 的 runId
 * 不同源,无法只凭 runId 关联到本季。故收窄口径改为按 **slug 是否本季参赛**:一个 slug 只要
 * 出现在 `participatingSlugs` 里,它遗留的历史失败记录就不算「没拿到参赛资格」(否则名单会与
 * 本季主排名自相矛盾——同一 slug 既被列进名单、又在排名里)。收录的因此只是本季未参赛模型的
 * 失败记录(按 `slug`、再按文件名升序,确定性)。
 *
 * 没走另两个候选:给 `season.yaml` 加 gen runId 引用要动契约(`season-config` / hld §9 / 范例);
 * 只把名单改名成「历史记录」不解决矛盾。比对用目录段,它与记录里的 `model` 同源(gen 侧
 * `failureRecordPath` 就用 `model` 当目录名)。
 */
export const readFailureRecords = (
  root: string,
  participatingSlugs: ReadonlySet<string>,
): readonly FailureRecord[] => {
  const archiveDir = join(root, "archive");
  let slugs: readonly string[];
  try {
    slugs = readdirSync(archiveDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (cause) {
    throw new Error(`读不到存档目录 ${archiveDir}:${messageOf(cause)}`);
  }
  const records: FailureRecord[] = [];
  for (const slug of slugs) {
    if (participatingSlugs.has(slug)) {
      continue;
    }
    const slugDir = join(archiveDir, slug);
    const files = readdirSync(slugDir)
      .filter((name) => name.startsWith(FAILURE_RECORD_PREFIX) && name.endsWith(".json"))
      .sort();
    for (const file of files) {
      const filePath = join(slugDir, file);
      try {
        records.push(JSON.parse(readFileSync(filePath, "utf8")) as FailureRecord);
      } catch (cause) {
        throw new Error(`失败记录 ${filePath} 不是合法 JSON:${messageOf(cause)}`);
      }
    }
  }
  return records;
};

/**
 * 落 human-facing 的两个产物:每局一篇 `narrative/<对局>.md` + 一份 `report.md`。
 *
 * 叙事**每局都生成**(hld §8.3):成功局走 `parseReplay` 读回放(坏回放原样上抛);被剔除
 * 出排名的失败局即使没写出回放,也写一篇说明「本局被排除 + 原因」的叙事(shell 见
 * `renderExcludedNarrative`)。`report.md` 只引用代表性几篇。
 */
export const writeReportArtifacts = (outputDir: string, report: SeasonReport): void => {
  const narrativePathOf = (matchId: string): string =>
    join(outputDir, "narrative", `${matchId}.md`);
  const replayPathOf = (matchId: string): string =>
    join(outputDir, "matches", matchId, "replay.jsonl");

  const narratives = new Map<string, string>();
  // 成功局:回放是「events 的纯函数」的来源;一律经 `@model-war/replay` 的 `parseReplay` 读入。
  for (const match of report.matches) {
    const text = renderNarrative(parseReplay(replayPathOf(match.matchId)));
    narratives.set(match.matchId, text);
    writeTextFile(narrativePathOf(match.matchId), text);
  }
  // 被剔除的失败局:**仍每局一篇**(没有可用回放则退化成「本局被排除」说明 + 部分回放时间线)。
  for (const issue of report.matchIssues) {
    if (!issue.excludedFromRanking) {
      continue;
    }
    writeTextFile(
      narrativePathOf(issue.matchId),
      renderExcludedNarrative(issue, tryParseReplay(replayPathOf(issue.matchId))),
    );
  }

  const representatives = selectRepresentativeMatches(report).map((matchId) => ({
    matchId,
    summary: summarizeNarrative(narratives.get(matchId) ?? ""),
  }));
  writeTextFile(join(outputDir, "report.md"), renderReportMarkdown({ report, representatives }));
};
