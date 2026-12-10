/**
 * 每场一个比赛上下文包(match context sidecar):开场介绍要的全部事实一次给齐。
 *
 * ── 口径:「本场之前」= report.json 里本场之前的局 ──
 *
 * 战绩取 report 的 `matches` 数组中**下标在本场之前**的局(数组序即调度字典序,
 * 不是真实开赛钟序——并发池的完成序没有落盘)。这条口径计算字段里写死为
 * `beforeScope: "report-order"`,免得下游拿它当「开赛前一刻的真实战绩」误读。
 * 名次按本场之前的人均得分排(与 runner 的 `rankSeason` 同口径:总分 / 出场局数,
 * 并列同名次、下一名跳号);总分直接累加报告已算好的 `perMatchScores`,不在这里
 * 重算名次积分公式——同一份公式写两处迟早分叉。
 *
 * ── 身份对账 ──
 *
 * `--match-id` 指错场时,本场座位上的模型与报告里那场对不上。产出 sidecar 前
 * 逐座对一次 slug(meta 的 `archiveRef` 与报告 `seats[]` 同源),对不上即抛
 * `RecordFormatError` 拒跑,不给一支片子配另一场的战绩。
 *
 * ── 口播名(speechName)──
 *
 * 仓库里没有 TTS 发音词典,这一栏是**确定性机械派生**(不是猜读法):
 * 展示名去掉渠道后缀后,连字符与斜杠转空格、点号保留
 * (`deepseek-v4.1-flash` → `deepseek v4.1 flash`)。专名怎么断句由下游 TTS 引擎
 * 的常规读法决定;将来有人工词典时在这一处替换派生即可,字段名不变。
 *
 * ── 屏幕方位 ──
 *
 * 基地坐标对地图中线比较:左半为「左」、右半为「右」,上半为「上」、下半为「下」
 * (y 向下为行进方向,与渲染的画布坐标一致)。恰在中线上归右/下。
 */

import type { MapDefinition } from "@model-war/schema";
import type { ReplayMetaLine } from "@model-war/schema";

import { RecordFormatError, recordKeyOf } from "./record.js";
import type { SeatView } from "./replay-frame.js";
import { labelOf } from "./watch-screen.js";

/** 「近 N 场」的 N。定死在这一处,sidecar 里以 `recent.n` 自述,下游不必猜口径。 */
export const RECENT_N = 5;

export type MatchContextPlayer = {
  readonly seat: number;
  /** 模型全称(meta 里的 `model`,即 models.yaml 的 slug 原样)。 */
  readonly model: string;
  /** 录示名:展示名,去掉 `-free` 渠道后缀(与开屏亮相牌同一口径)。 */
  readonly displayName: string;
  /** TTS 口播名:展示名机械派生(见文件头注)。 */
  readonly speechName: string;
  /** 主色(与画面同一套确定性分配)。 */
  readonly color: string;
  /** 基地坐标(地图 `sites` 里该座位的 base 点)。地图没有该座位基地时缺省。 */
  readonly base?: { readonly x: number; readonly y: number };
  /** 基地在屏幕上的方位:左上 / 右上 / 左下 / 右下。 */
  readonly screenPosition?: string;
  /** 本场之前的战绩。 */
  readonly before: MatchContextBefore;
};

export type MatchContextBefore = {
  /** 按本场之前人均得分排的赛季名次(1 起,同分同名次)。 */
  readonly seasonRank: number;
  /** 本场之前总分(名次积分累加,取自报告 `perMatchScores`)。 */
  readonly totalPoints: number;
  readonly played: number;
  readonly wins: number;
  /** 近 `RECENT_N` 场:场数、胜场、胜率(0..1,出场为 0 时 `null`)。 */
  readonly recent: {
    readonly n: number;
    readonly played: number;
    readonly wins: number;
    readonly winRate: number | null;
  };
  /** 本场之前在**本场地图**上的出场/胜场/胜率。 */
  readonly mapRecord: {
    readonly map: string;
    readonly played: number;
    readonly wins: number;
    readonly winRate: number | null;
  };
};

export type MatchContext = {
  readonly matchId: string;
  readonly map: string;
  /** 「本场之前」的取数口径自述(见文件头注)。 */
  readonly beforeScope: "report-order";
  readonly players: readonly MatchContextPlayer[];
};

const fail = (detail: string): never => {
  throw new RecordFormatError(`比赛上下文:${detail}`);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type ReportMatch = {
  readonly matchId: string;
  readonly map: string;
  readonly seatSlugs: readonly string[];
  readonly rankings: readonly number[];
  readonly scores: readonly number[];
};

const matchAt = (value: unknown, at: number): ReportMatch => {
  if (!isRecord(value)) return fail(`matches[${String(at)}] 不是对象`);
  const matchId = value["matchId"];
  const map = value["map"];
  const seats = value["seats"];
  const rankings = value["rankings"];
  const scores = value["perMatchScores"];
  if (typeof matchId !== "string" || matchId === "")
    return fail(`matches[${String(at)}] 缺 matchId`);
  if (typeof map !== "string" || map === "") return fail(`matches[${String(at)}] 缺 map`);
  if (!Array.isArray(seats) || seats.length !== 4)
    return fail(`matches[${String(at)}] 的 seats 须为四座`);
  if (!Array.isArray(rankings) || rankings.length !== 4)
    return fail(`matches[${String(at)}] 的 rankings 须为四座`);
  if (!Array.isArray(scores) || scores.length !== 4)
    return fail(`matches[${String(at)}] 的 perMatchScores 须为四座`);
  const seatSlugs = seats.map((seat, seatAt) => {
    if (typeof seat !== "string" || seat === "")
      return fail(`matches[${String(at)}].seats[${String(seatAt)}] 不是非空字符串`);
    return recordKeyOf(seat);
  });
  const rankValues = rankings.map((rank, seatAt) => {
    if (typeof rank !== "number" || !Number.isInteger(rank))
      return fail(`matches[${String(at)}].rankings[${String(seatAt)}] 不是整数`);
    return rank;
  });
  const scoreValues = scores.map((score, seatAt) => {
    if (typeof score !== "number" || !Number.isFinite(score))
      return fail(`matches[${String(at)}].perMatchScores[${String(seatAt)}] 不是数字`);
    return score;
  });
  return { matchId, map, seatSlugs, rankings: rankValues, scores: scoreValues };
};

const winRateOf = (wins: number, played: number): number | null =>
  played === 0 ? null : Math.round((wins / played) * 10000) / 10000;

const speechNameOf = (displayName: string): string => displayName.replace(/[-/:]+/g, " ").trim();

const screenPositionOf = (x: number, y: number, size: number): string =>
  `${x < size / 2 ? "左" : "右"}${y < size / 2 ? "上" : "下"}`;

/**
 * 报告原文(已 `JSON.parse`)+ 本场 meta / 地图 / 座位表 → 比赛上下文包。
 * 找不到 `matchId`、或座位身份对不上,即抛 `RecordFormatError`。
 */
export const matchContextOf = (input: {
  readonly matchId: string;
  readonly source: unknown;
  readonly meta: ReplayMetaLine;
  readonly map: MapDefinition;
  readonly seats: readonly SeatView[];
}): MatchContext => {
  if (!isRecord(input.source)) return fail("顶层不是对象");
  const matchesRaw = input.source["matches"];
  if (!Array.isArray(matchesRaw)) return fail('缺 "matches" 数组(报告原文)');

  // 只解析到本场为止:本场之后的局形状坏了不该拦住本场的上下文包。
  const parsed: ReportMatch[] = [];
  let target: ReportMatch | undefined;
  for (let at = 0; at < matchesRaw.length; at += 1) {
    const match = matchAt(matchesRaw[at], at);
    if (match.matchId === input.matchId) {
      target = match;
      break;
    }
    parsed.push(match);
  }
  if (target === undefined) {
    return fail(`report.json 里没有对局 ${input.matchId}(--match-id 指错场了)`);
  }
  const before = parsed;

  const playersBySeat = [...input.meta.players].sort((a, b) => a.seat - b.seat);
  // 身份对账:meta 的 archiveRef slug 与报告 seat slug 逐座一致才继续。
  playersBySeat.forEach((player) => {
    if (recordKeyOf(player.archiveRef) !== target!.seatSlugs[player.seat]) {
      return fail(
        `座位 ${String(player.seat)} 的模型对不上(meta 是 ${recordKeyOf(player.archiveRef)},` +
          `报告 ${input.matchId} 那一场是 ${target!.seatSlugs[player.seat] ?? "?"}):` +
          "--match-id 与回放不是同一场",
      );
    }
  });

  // 本场之前每个 slug 的出场史(按报告序)。
  type History = {
    played: number;
    wins: number;
    points: number;
    results: { map: string; win: boolean }[];
  };
  const histories = new Map<string, History>();
  const historyOf = (slug: string): History => {
    let history = histories.get(slug);
    if (history === undefined) {
      history = { played: 0, wins: 0, points: 0, results: [] };
      histories.set(slug, history);
    }
    return history;
  };
  for (const match of before) {
    match.seatSlugs.forEach((slug, seat) => {
      const history = historyOf(slug);
      const win = match.rankings[seat] === 1;
      history.played += 1;
      history.points += match.scores[seat] ?? 0;
      if (win) history.wins += 1;
      history.results.push({ map: match.map, win });
    });
  }
  // 本场四位也进候选名册(首场时人人 0 局、0 分,名次并列第 1)。
  for (const player of playersBySeat) {
    historyOf(recordKeyOf(player.archiveRef));
  }
  const averageOf = (slug: string): number => {
    const history = histories.get(slug)!;
    return history.played === 0 ? 0 : history.points / history.played;
  };
  const seasonRankOf = (slug: string): number =>
    1 + [...histories.keys()].filter((other) => averageOf(other) > averageOf(slug)).length;

  const players: MatchContextPlayer[] = playersBySeat.map((player) => {
    const slug = recordKeyOf(player.archiveRef);
    const history = histories.get(slug)!;
    const seatView = input.seats.find((seat) => seat.seat === player.seat);
    const model = seatView?.model ?? player.model;
    const displayName = seatView === undefined ? model : labelOf(seatView);
    const baseSite = input.map.sites.find(
      (site) => site.kind === "base" && site.initialOwner === player.seat,
    );
    const recentResults = history.results.slice(-RECENT_N);
    const recentWins = recentResults.filter((result) => result.win).length;
    const mapResults = history.results.filter((result) => result.map === target!.map);
    const mapWins = mapResults.filter((result) => result.win).length;
    return {
      seat: player.seat,
      model,
      displayName,
      speechName: speechNameOf(displayName),
      color: seatView?.color ?? "",
      ...(baseSite === undefined
        ? {}
        : {
            base: { x: baseSite.x, y: baseSite.y },
            screenPosition: screenPositionOf(baseSite.x, baseSite.y, input.map.size),
          }),
      before: {
        seasonRank: seasonRankOf(slug),
        totalPoints: history.points,
        played: history.played,
        wins: history.wins,
        recent: {
          n: RECENT_N,
          played: recentResults.length,
          wins: recentWins,
          winRate: winRateOf(recentWins, recentResults.length),
        },
        mapRecord: {
          map: target!.map,
          played: mapResults.length,
          wins: mapWins,
          winRate: winRateOf(mapWins, mapResults.length),
        },
      },
    };
  });

  return { matchId: input.matchId, map: target.map, beforeScope: "report-order", players };
};
