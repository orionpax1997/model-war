/**
 * `modelwar render --record <report.json>`:把一批对局的赛季战绩读成开屏亮相牌上的小字。
 *
 * ── 为什么住在 watch 而不在 runner ──
 *
 * 报告的形状真源是 `@model-war/runner` 的 `SeasonReport` 类型,而依赖方向是「runner 用 watch」,
 * watch 反过来 import runner 会成环。所以这里**只认结构**:`matches[].seats` / `matches[].rankings`、
 * `anchoredStrength.entries[]`(缺席时回退 `strength.entries[]`)的 `player` / `rank` / `strength`,
 * 以及花费的 `generationStats[].budgetCostMicroUsd` / `standings[].generationCostMicroUsd` 几栏,
 * 逐层收窄;形状不对抛 `RecordFormatError`,由 `render` 以退出码 1 拒跑——不静默降级成「没有小字」,
 * 那会让观众以为这批对局本来就没有战绩。
 *
 * ── 小字的口径(S1 起)──
 *
 * ```text
 * #1 · 版本之神
 * 战力指数 2863 · 平均名次 1.28
 * 吃鸡几率 78.6% · 花费成本 $0.54
 * ```
 *
 * - **名次与战力指数取锚定榜**(`anchoredStrength.entries[]`):战力指数 = 锚定强度 ×1000
 *   取整,与赛季报告 `战力指数` 同尺度;名次前缀 `#N` 是同一份榜的 `rank`。报告没有锚定段
 *   时回退 `strength.entries[]`(其 `strength` 同样 ×1000),两份都没有即拒跑。锚=全体时
 *   两榜同值,锚是子集时以锚定榜为准——开屏说的是这份赛季的正式头衔,不是参考列。
 * - **标签语是编辑内容,住在 watch**(`taglines.ts`,按 slug 一句话);没有登记的模型少这一行,
 *   不猜。第一行带 `#N` 前缀是绘制端的契约(名次挪到名字右上角做上标),标签语跟在前缀之后;
 *   无标签语时第一行直接是名次与战力指数。
 * - **平均名次**由 `matches` 的四档次数现算(加权平均,两位小数,整数运算取整)。
 * - **吃鸡几率**的分母是该模型自己的出场局数,不按报告总局数。叫「吃鸡几率」不叫「胜率」:
 *   四人局里名次第 1 才算赢,且名次来自强度榜(整季名次分布拟合),不来自冠军次数——
 *   稳定前二者的吃鸡几率可以很低、名次却很靠前。
 * - **花费成本**是生成该参赛档的花费(微美元整数 → 美元两位,整数运算格式化):优先取
 *   **预算值** `generationStats[].budgetCostMicroUsd.valueMicroUsd`(单价表目录价估算,口径
 *   与赛季平表的预算列同源),无预算时回退赛季平表回写的定稿值
 *   `standings[].generationCostMicroUsd`,再回退渠道自报 `generationStats[].costMicroUsd.value`;
 *   三处都没有时**省略这一段**(不显示 `$0` 冒充无数据),其余行照常。
 * - 百分比与平均名次走整数运算(千分位 / 百分位取整),进位在两种机器上一致。
 *
 * ── 玩家身份按 slug 匹配,不按整条存档引用 ──
 *
 * 座位上是 `archive/<slug>/<runId>`,报告里的 `player` 也是同形。用 slug 而不是整串,是为了
 * 让「换过一次重新生成档、runId 变了」的战绩仍然能贴到同一个模型上;同 slug 的两个档
 * (不同 runId)在这套口径下是同一个模型,这正是观众认的那个身份。
 */

import type { ReplayMetaLine } from "@model-war/schema";

import type { SeatView } from "./replay-frame.js";
import { MODEL_TAGLINES } from "./taglines.js";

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

/** 一份榜读成 slug → 名次与战力指数(强度标度值 ×1000 取整)。 */
type Board = {
  readonly ranks: ReadonlyMap<string, number>;
  readonly power: ReadonlyMap<string, number>;
};

/**
 * 名次与战力指数所在的榜:优先 `anchoredStrength`(战力指数的定义榜),缺席时回退
 * `strength`(主强度榜)。两份都没有即拒:名次与战力指数是小字的第一行,不能猜。
 * 选中的那份若形状不对同样拒跑,不静默回退到另一份——两份都在却读不对,挑一份糊过去
 * 只会让开屏数字与报告对不上。
 */
const boardOf = (source: Record<string, unknown>): Board => {
  const anchored = source["anchoredStrength"];
  const useAnchored = isRecord(anchored);
  const field = useAnchored ? "anchoredStrength" : "strength";
  const board = useAnchored ? anchored : source["strength"];
  if (!isRecord(board)) {
    return fail(`缺 "${field}" 对象(名次与战力指数取该榜的 rank 与 strength)`);
  }
  const entries = board["entries"];
  if (!Array.isArray(entries)) {
    return fail(`缺 "${field}.entries" 数组`);
  }
  const ranks = new Map<string, number>();
  const power = new Map<string, number>();
  entries.forEach((entry, at) => {
    if (!isRecord(entry)) {
      return fail(`${field}.entries[${String(at)}] 不是对象`);
    }
    const player = entry["player"];
    const rank = entry["rank"];
    const strength = entry["strength"];
    if (typeof player !== "string" || player === "") {
      return fail(`${field}.entries[${String(at)}] 的 player 不是非空字符串`);
    }
    if (typeof rank !== "number" || !Number.isInteger(rank)) {
      return fail(`${field}.entries[${String(at)}] 的 rank 不是整数`);
    }
    if (typeof strength !== "number" || !Number.isFinite(strength)) {
      return fail(`${field}.entries[${String(at)}] 的 strength 不是有限数`);
    }
    const key = recordKeyOf(player);
    ranks.set(key, rank);
    power.set(key, Math.round(strength * 1000));
  });
  return { ranks, power };
};

/** 微美元整数(≥0):报告里花费的三种落盘形态统一走这道门。 */
const microOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

/**
 * 生成花费成本(微美元)按 slug 收成一张表,预算优先:
 *
 * 1. `generationStats[].budgetCostMicroUsd.valueMicroUsd`(单价表预算估算);
 * 2. `standings[].generationCostMicroUsd`(赛季平表回写的定稿值);
 * 3. `generationStats[].costMicroUsd.value`(渠道自报)。
 *
 * 三处都没有的模型不在表里——小字省略「花费成本」那一段,不显示 `$0` 冒充无数据。
 * 这三栏形状不对(类型不对)只当无值,不拒跑:花费是辅助行,缺它不该赔掉整片的其余小字
 * (与名次/战力指数「缺即拒」的纪律分工:第一行是头衔,这一段是注脚)。
 */
const costsOf = (source: Record<string, unknown>): ReadonlyMap<string, number> => {
  const budget = new Map<string, number>();
  const settled = new Map<string, number>();
  const self = new Map<string, number>();
  const stats = source["generationStats"];
  if (Array.isArray(stats)) {
    stats.forEach((entry) => {
      if (!isRecord(entry)) {
        return;
      }
      const archive = entry["archive"];
      if (typeof archive !== "string" || archive === "") {
        return;
      }
      const key = recordKeyOf(archive);
      const budgetEntry = entry["budgetCostMicroUsd"];
      const fromBudget = isRecord(budgetEntry) ? microOf(budgetEntry["valueMicroUsd"]) : undefined;
      if (fromBudget !== undefined) {
        budget.set(key, fromBudget);
      }
      const selfEntry = entry["costMicroUsd"];
      const fromSelf = isRecord(selfEntry) ? microOf(selfEntry["value"]) : undefined;
      if (fromSelf !== undefined) {
        self.set(key, fromSelf);
      }
    });
  }
  const standings = source["standings"];
  if (Array.isArray(standings)) {
    standings.forEach((entry) => {
      if (!isRecord(entry)) {
        return;
      }
      const player = entry["player"];
      if (typeof player !== "string" || player === "") {
        return;
      }
      const micro = microOf(entry["generationCostMicroUsd"]);
      if (micro !== undefined) {
        settled.set(recordKeyOf(player), micro);
      }
    });
  }
  const costs = new Map<string, number>();
  for (const [key, micro] of self) {
    costs.set(key, micro);
  }
  for (const [key, micro] of settled) {
    costs.set(key, micro);
  }
  for (const [key, micro] of budget) {
    costs.set(key, micro);
  }
  return costs;
};

/** 微美元整数 → `$4.83` 这种两位美元(先取整到分,再拆整数位与小数位;全程整数运算)。 */
const formatCostOf = (microUsd: number): string => {
  const cents = Math.round(microUsd / 10_000);
  return `$${String(Math.trunc(cents / 100))}.${String(cents % 100).padStart(2, "0")}`;
};

/** 四档次数 → 平均名次,两位小数(百分位取整,进位纪律同 `percentOf`)。 */
const averageRankOf = (byRank: readonly number[], played: number): string => {
  const weighted = byRank.reduce((sum, n, index) => sum + (index + 1) * n, 0);
  const hundredths = Math.round((weighted * 100) / played);
  return `${String(Math.trunc(hundredths / 100))}.${String(hundredths % 100).padStart(2, "0")}`;
};

/**
 * `matches` 读成 slug → 出战局数 / 四档名次次数(下标 0..3 对应名次 1..4,第 1 档即冠军次数)。
 *
 * 只数**报告里真的记了名次的局**:`seats` 给出座位 i 上的玩家,`rankings[i]` 是他的名次,
 * 两者按座位号对齐——这是报告里唯一的「谁坐哪」来源,不另建一份。
 */
const talliesOf = (
  matches: readonly unknown[],
): {
  readonly played: ReadonlyMap<string, number>;
  readonly counts: ReadonlyMap<string, readonly number[]>;
} => {
  const played = new Map<string, number>();
  const counts = new Map<string, number[]>();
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
      if (rank < CHAMPION_RANK || rank > SEAT_COUNT) {
        return fail(
          `matches[${String(at)}].rankings[${String(seat)}] 超出 1..${String(SEAT_COUNT)}:${String(rank)}`,
        );
      }
      const key = recordKeyOf(player);
      played.set(key, (played.get(key) ?? 0) + 1);
      const byRank = counts.get(key) ?? [0, 0, 0, 0];
      byRank[rank - 1] = (byRank[rank - 1] ?? 0) + 1;
      counts.set(key, byRank);
    }
  });
  return { played, counts };
};

/**
 * 报告(已 `JSON.parse` 的任意值)→ slug → 小字行(2 或 3 行,见文件头口径)。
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
  const board = boardOf(source);
  const costs = costsOf(source);
  const { played, counts } = talliesOf(matches);
  const lines = new Map<string, readonly string[]>();
  for (const [key, count] of played) {
    const rank = board.ranks.get(key);
    if (rank === undefined) {
      return fail(`榜的 entries 里没有 ${key}(出场 ${String(count)} 局却没有名次)`);
    }
    const power = board.power.get(key);
    if (power === undefined) {
      return fail(`榜的 entries 里没有 ${key} 的 strength(战力指数无从填写)`);
    }
    const byRank = counts.get(key) ?? [0, 0, 0, 0];
    const won = byRank[0] ?? 0;
    // 数值补空格是旧路径的兜底:新口径由绘制层按实测列宽右对齐(见 watch-screen 的栅格),
    // 这里补宽只是让认不出栅格形状的行在逐段绘制时也不至于错位太离谱。
    const stats = `战力指数 ${String(power).padStart(4, " ")} · 平均名次 ${averageRankOf(byRank, count)}`;
    const micro = costs.get(key);
    const chance = `吃鸡几率 ${percentOf(won, count).padStart(6, " ")}`;
    const tail =
      micro === undefined ? chance : `${chance} · 花费成本 ${formatCostOf(micro).padStart(5, " ")}`;
    const tagline = MODEL_TAGLINES[key];
    lines.set(
      key,
      tagline === undefined
        ? [`#${String(rank)} · ${stats}`, tail]
        : [`#${String(rank)} · ${tagline}`, stats, tail],
    );
  }
  return lines;
};

/**
 * 横幅副标题(如「15 模型 · 5460 局」):模型数取榜上不重复的 slug 数(与小字同源),
 * 局数取 `matches` 的条数。任一数不出来就返回 `undefined` —— 横幅只画标题,
 * 不编一个数出来。
 */
export const seasonNoteOf = (source: unknown): string | undefined => {
  if (!isRecord(source)) {
    return undefined;
  }
  const matches = source["matches"];
  const board = isRecord(source["anchoredStrength"])
    ? source["anchoredStrength"]
    : source["strength"];
  const entries = isRecord(board) ? board["entries"] : undefined;
  if (!Array.isArray(matches) || !Array.isArray(entries)) {
    return undefined;
  }
  const models = new Set<string>();
  for (const entry of entries) {
    if (isRecord(entry) && typeof entry["player"] === "string") {
      models.add(recordKeyOf(entry["player"]));
    }
  }
  if (models.size === 0) {
    return undefined;
  }
  return `${String(models.size)} 模型 · ${String(matches.length)} 局`;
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
