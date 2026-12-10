/**
 * `modelwar render --record <report.json>`:把一批对局的赛季战绩读成开屏亮相牌上的两行小字。
 *
 * ── 为什么住在 watch 而不在 runner ──
 *
 * 报告的形状真源是 `@model-war/runner` 的 `SeasonReport` 类型,而依赖方向是「runner 用 watch」,
 * watch 反过来 import runner 会成环。所以这里**只认结构**:`matches[].seats` / `matches[].rankings`
 * 与 `strength.entries[].player` / `strength.entries[].rank` 四栏,逐层收窄;形状不对抛
 * `RecordFormatError`,由 `render` 以退出码 1 拒跑——不静默降级成「没有小字」,那会让观众以为
 * 这批对局本来就没有战绩。
 *
 * ── 两行字的口径 ──
 *
 * ```text
 * #1 · 胜率 88.2%
 * 127 胜 / 144 局
 * ```
 *
 * - **名次取强度榜**(`strength.entries[].rank`,报告的主榜),不取名次积分那一列:两套口径
 *   不一致时以小字里那一个为准,读者不必在开屏两秒里去追第二套口径。
 * - **胜率的分母是该模型的出场局数**,不是「报告里的对局总数」——有模型缺局时两者不同,
 *   而覆盖率问题不该由开屏数字来暗示。
 * - 百分比走整数:`Math.round(wins * 1000 / played)` 得到千分位,再拆成整数位与小数位。
 *   不经浮点、不做二次四舍五入,于是 `88.24%` 与 `88.25%` 的进位在两种机器上一致。
 *
 * ── 玩家身份按 slug 匹配,不按整条存档引用 ──
 *
 * 座位上是 `archive/<slug>/<runId>`,报告里的 `player` 也是同形。用 slug 而不是整串,是为了
 * 让「换过一次重新生成档、runId 变了」的战绩仍然能贴到同一个模型上;同 slug 的两个档
 * (不同 runId)在这套口径下是同一个模型,这正是观众认的那个身份。
 */

import type { ReplayMetaLine } from "@model-war/schema";

import type { SeatView } from "./replay-frame.js";

/** 战绩文件读不出或形状不对。`render` 据此拒跑(退出码 1),不降级成没有小字。 */
export class RecordFormatError extends Error {}

/** 四人局。与引擎/报告的座位数同值;这里写死是因为本模块只画四人局的开屏。 */
const SEAT_COUNT = 4;

/** 名次 1 = 冠军(与 `report.json` 的 `rankings` 同一口径:名次越小越好)。 */
const CHAMPION_RANK = 1;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fail = (detail: string): never => {
  throw new RecordFormatError(`战绩文件形状不对:${detail}`);
};

/** 存档引用 `archive/<slug>/<runId>` → `<slug>`;无分隔符则取整串。 */
export const recordKeyOf = (archiveRef: string): string => archiveRef.split("/")[1] ?? archiveRef;

/** 千分位整数 → `88.2%` 这种一位小数的百分数(全程整数运算)。 */
const percentOf = (wins: number, played: number): string => {
  const tenths = Math.round((wins * 1000) / played);
  return `${String(Math.trunc(tenths / 10))}.${String(tenths % 10)}%`;
};

/** `strength.entries` 读成 slug → 强度名次。缺这栏即拒:名次是小字的第一行,不能猜。 */
const ranksOf = (source: Record<string, unknown>): ReadonlyMap<string, number> => {
  const strength = source["strength"];
  if (!isRecord(strength)) {
    return fail('缺 "strength" 对象(名次取强度榜的 rank)');
  }
  const entries = strength["entries"];
  if (!Array.isArray(entries)) {
    return fail('缺 "strength.entries" 数组');
  }
  const ranks = new Map<string, number>();
  entries.forEach((entry, at) => {
    if (!isRecord(entry)) {
      return fail(`strength.entries[${String(at)}] 不是对象`);
    }
    const player = entry["player"];
    const rank = entry["rank"];
    if (typeof player !== "string" || player === "") {
      return fail(`strength.entries[${String(at)}] 的 player 不是非空字符串`);
    }
    if (typeof rank !== "number" || !Number.isInteger(rank)) {
      return fail(`strength.entries[${String(at)}] 的 rank 不是整数`);
    }
    ranks.set(recordKeyOf(player), rank);
  });
  return ranks;
};

/**
 * `matches` 读成 slug → 出战局数 / 胜场。
 *
 * 只数**报告里真的记了名次的局**:`seats` 给出座位 i 上的玩家,`rankings[i]` 是他的名次,
 * 两者按座位号对齐——这是报告里唯一的「谁坐哪」来源,不另建一份。
 */
const talliesOf = (
  matches: readonly unknown[],
): { readonly played: ReadonlyMap<string, number>; readonly wins: ReadonlyMap<string, number> } => {
  const played = new Map<string, number>();
  const wins = new Map<string, number>();
  matches.forEach((match, at) => {
    if (!isRecord(match)) {
      return fail(`matches[${String(at)}] 不是对象`);
    }
    const seats = match["seats"];
    const rankings = match["rankings"];
    if (!Array.isArray(seats) || !Array.isArray(rankings)) {
      return fail(`matches[${String(at)}] 缺 seats / rankings`);
    }
    if (seats.length !== SEAT_COUNT || rankings.length !== SEAT_COUNT) {
      return fail(
        `matches[${String(at)}] 的 seats / rankings 长度须为 ${String(SEAT_COUNT)},` +
          `实际 ${String(seats.length)} / ${String(rankings.length)}`,
      );
    }
    for (let seat = 0; seat < SEAT_COUNT; seat += 1) {
      const player = seats[seat];
      const rank = rankings[seat];
      if (typeof player !== "string" || player === "") {
        return fail(`matches[${String(at)}].seats[${String(seat)}] 不是非空字符串`);
      }
      if (typeof rank !== "number" || !Number.isInteger(rank)) {
        return fail(`matches[${String(at)}].rankings[${String(seat)}] 不是整数`);
      }
      const key = recordKeyOf(player);
      played.set(key, (played.get(key) ?? 0) + 1);
      if (rank === CHAMPION_RANK) {
        wins.set(key, (wins.get(key) ?? 0) + 1);
      }
    }
  });
  return { played, wins };
};

/**
 * 报告(已 `JSON.parse` 的任意值)→ slug → 两行小字。
 *
 * 只产出**至少出场过一局**的模型:没有出战记录的档开屏上不该有一行猜出来的数字。
 */
export const recordLinesOf = (source: unknown): ReadonlyMap<string, readonly string[]> => {
  if (!isRecord(source)) {
    return fail("顶层不是对象");
  }
  const matches = source["matches"];
  if (!Array.isArray(matches)) {
    return fail('缺 "matches" 数组');
  }
  const ranks = ranksOf(source);
  const { played, wins } = talliesOf(matches);
  const lines = new Map<string, readonly string[]>();
  for (const [key, count] of played) {
    const rank = ranks.get(key);
    if (rank === undefined) {
      return fail(`strength.entries 里没有 ${key}(出场 ${String(count)} 局却没有名次)`);
    }
    const won = wins.get(key) ?? 0;
    lines.set(key, [
      `#${String(rank)} · 胜率 ${percentOf(won, count)}`,
      `${String(won)} 胜 / ${String(count)} 局`,
    ]);
  }
  return lines;
};

/**
 * 把战绩贴到座位上:`meta.players[]` 的存档引用给出 slug,座位表给出模型名,两边在这里对上。
 *
 * 贴不上(**座位上有个模型报告里没有**)即抛错而不是少画一行:开屏四块牌缺一块小字,
 * 看着像「这个模型没战绩」,而真相往往是 `--record` 指向了别的批次。
 */
export const attachRecordsOf = (
  seats: readonly SeatView[],
  players: ReplayMetaLine["players"],
  record: ReadonlyMap<string, readonly string[]>,
): readonly SeatView[] => {
  const byModel = new Map<string, readonly string[]>();
  for (const player of players) {
    const lines = record.get(recordKeyOf(player.archiveRef));
    if (lines !== undefined) {
      byModel.set(player.model, lines);
    }
  }
  return seats.map((seat) => {
    const lines = byModel.get(seat.model);
    if (lines === undefined) {
      throw new RecordFormatError(
        `战绩里没有 ${seat.model}(座位 ${String(seat.seat)}):` +
          "--record 指的可能是另一个批次的对局,请换成本批的 report.json",
      );
    }
    return { ...seat, record: lines };
  });
};
