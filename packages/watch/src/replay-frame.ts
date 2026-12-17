/**
 * 回放 → 画面所需事实的**逐帧切片**。
 *
 * ── 这一段为什么不留在绘图代码里 ──
 *
 * 绘图要的东西比回放行少:座位名与颜色、地形、每帧的单位/点位/玩家、以及**这一帧发生了哪些
 * 事件**。这些都能从两处来源算出来,而算错了没有任何视觉信号(画歪了也是画)。把它们抽成
 * 纯函数,才能用断言钉住「第 N 帧的事件集」「座位颜色」「地图解析结果」。
 *
 * ── 地图按 `meta.mapHash` 自动解析:找不到即拒跑 ──
 *
 * 地形不在回放里(回放只记 `mapHash`),所以渲染器必须自己找地图。判据是
 * `sha256(文件字节) === meta.mapHash`,与 `maps/*.json` 的写出方式一致。
 * **不允许无地图降级**:没有地图就画不出地形与点位,硬画一张只有单位的图会让人觉得「这局
 * 地图长这样」——那是新造事实。对不上就拒跑并点名 `mapHash` 与扫描目录。
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import type {
  MapDefinition,
  ReplayMetaLine,
  ReplayResultLine,
  ReplayTickLine,
} from "@model-war/replay";

/** 四个座位的颜色表。`seatsOf` 给出的是**本局**每个座位的颜色,见 `assignSeatColors`。 */
export const SEAT_COLORS = ["#ffc857", "#4d6bfe", "#e852a0", "#007c70"] as const;

/** 中立点位/无主单位的颜色。 */
export const NEUTRAL_COLOR = "#8d9aa2";

/**
 * 按座位号取色。只在**没有本局座位表**时使用;绘图走 `SeatView.color`。
 */
export const colorOfSeat = (owner: number): string => SEAT_COLORS[owner] ?? NEUTRAL_COLOR;

/** 地图解析失败。调用方据此拒跑(退出码 1),不降级。 */
export class MapLookupError extends Error {}

/**
 * 按 `mapHash` 在 `mapsDir` 里找地图:扫全部 `*.json`,取 `sha256(字节)` 全等的那份。
 *
 * 只比全长、不做前缀匹配:前缀撞上时按前缀放行会画出另一张图的地形,而画面上没有任何一处
 * 会显示「这是猜的」。撞不上就抛 `MapLookupError`,消息里带 `mapHash` 与扫描目录。
 */
export const findMapByHash = (mapsDir: string, mapHash: string): MapDefinition => {
  let candidates: readonly string[];
  try {
    candidates = readdirSync(mapsDir).filter((name) => name.endsWith(".json"));
  } catch (cause) {
    throw new MapLookupError(
      `读不到地图目录 ${mapsDir}:${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  for (const name of candidates) {
    const path = join(mapsDir, name);
    const bytes = readFileSync(path);
    if (createHash("sha256").update(bytes).digest("hex") === mapHash) {
      return JSON.parse(bytes.toString("utf8")) as MapDefinition;
    }
  }
  throw new MapLookupError(
    `${mapsDir} 里没有 mapHash 为 ${mapHash} 的地图` +
      `(扫了 ${String(candidates.length)} 份 .json;判据是文件字节的 sha256)`,
  );
};

/** 座位 → 模型名。下标即座位号(meta 行的 `players[]` 按下标认座位)。 */
export type SeatView = {
  readonly seat: number;
  readonly model: string;
  readonly color: string;
  /**
   * 这个座位在开屏亮相牌上、名字下面另起的两行小字(赛季战绩,见 `./record.js`)。
   *
   * 缺省时不画小字:**名字牌只画从回放里读得出来的东西**;战绩是外部输入、由
   * `modelwar render --record <report.json>` 显式带进来,没带就没有这一栏。
   */
  readonly record?: readonly string[];
};

/**
 * 观众对少数模型有固定颜色联想,这些颜色**只按模型族**发,不按座位。
 * 其余座位从 `FALLBACK_COLORS` 里取——不是任意 RGB,而是能在草地上分辨、彼此隔开的一组。
 *
 * 这张表故意长得很慢,**只收「品牌色唯一」的族**:厂商只有一种颜色,观众才对应得上人。
 * qwen4 / glm / step 曾经各定过一支,现场渲出来是场上三团分不出的蓝——三家的官方色全挤在
 * 蓝区(230°邻域),而它们又总同场。已摧回:它们走备用池拿随机色,随机色至少与本场其他
 * 座位色拉得开(见 `MIN_SEAT_DISTANCE`),比一个认不出的「品牌色」强。
 *
 * 取值取厂商**官方品牌色**,不取立绘里的近似色:
 *
 * - `deepseek` `#4d6bfe` DeepSeek 蓝(各家色卡里它唯一的品牌色)
 * - `claude` / `anthropic` `#d97757` Anthropic 陶土色
 * - `minimax` `#e2167e` MiniMax 品牌色 1(洋红)。品牌书主推的渐变是珊瑚红,洋红是
 *   它的姊妹色——两者放一起会糊,只取洋红
 *
 * 阶跃星辰的官方形象是**浅蓝发 + 白裙黑外套 + 方块**,不是它官网那支 Azure Radiance;
 * 但这也说明它的颜色联想不像 DeepSeek 蓝那样唯一,所以不入表。
 */
export const KNOWN_COLORS: Readonly<Record<string, string>> = {
  deepseek: "#4d6bfe",
  claude: "#d97757",
  anthropic: "#d97757",
  minimax: "#e2167e",
};

/**
 * 备用阵营色:亮度与色相都拉开,保证两个座位在地图上分得清。
 *
 * 这张表也得让着 `KNOWN_COLORS`:池里的色是死的、固定色也是死的,两边撞了就只能靠
 * 运行时过滤,那会白白弄少可用色。以前池里有 `#e852a0`(与 minimax 洋红只差 5°)、
 * `#e04c50`(与 claude 陶土同色相)、`#ee931b`(与陶土差 19°),已全换掉。
 *
 * 池**内**也不留近似色:八个色里会有「黄 40° 与黄 54°」这种对子,单看距离能过闸,
 * 渲出来却是两家一样的黄。所以收到六个色、色相环上隔开(0/40/86/142/189/271),
 * 两两最小 redmean 是 42768。测试里两条都钉着:池内两两、池对固定色。
 *
 * 原来的 `#007c70`(174°)与橄榄绿 `#4d7c0f`(86°)数值距离过关,但在绿色草地上,小人剪影
 * 的两支深绿糊成同一团(EP08 实测)。换青蓝 `#06b6d4`(189°):与橄榄绿隔 103° 色相,
 * 草地底色是黄绿,蓝绿小人靠墨线也能分出来。
 */
export const FALLBACK_COLORS = [
  "#b91c1c",
  "#ffc857",
  "#4d7c0f",
  "#22c55e",
  "#06b6d4",
  "#9c62d2",
] as const;

/** 两个阵营色的色相最小间隔。低于它两个座位在草地上会糊成一片。 */
const MIN_HUE_GAP = 0.12;

/** 加权 RGB 距离(redmean,全整数)。阵营色「分不分得开」的尺子:闸值比较不需要开方。 */
export const colorDistance = (left: string, right: string): number => {
  const channels = (hex: string): readonly number[] => [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
  const [r1 = 0, g1 = 0, b1 = 0] = channels(left);
  const [r2 = 0, g2 = 0, b2 = 0] = channels(right);
  const mean = (r1 + r2) >> 1;
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return (((512 + mean) * dr * dr) >> 8) + 4 * dg * dg + (((767 - mean) * db * db) >> 8);
};

/**
 * 两个座位色还要拉开到这么远(redmean)。与 `MIN_HUE_GAP` 分工不同:色相管「看着就是
 * 同一个颜色」,距离管「同色相、深浅差一大截也一样像同一家」。
 *
 * 取 20000 的依据:固定色之间最小的一对(claude 陶土对 minimax 洋红)是 41111,而备用池
 * 里与某个固定色最像的三个是 `#e04c50` 7640 / `#ee931b` 12002 / `#e852a0` 16933——
 * 这三个都不该与那个固定色同场;次一个 `#9c62d2` 20556 过关。
 */
const MIN_SEAT_DISTANCE = 20000;

/** 模型名 → 模型族(`deepseek-v4.1-flash` → `deepseek`)。族是固定色的判据。 */
export const familyOf = (model: string): string =>
  (model.toLowerCase().split("/").at(-1) ?? model).split("-")[0] ?? model;

const hueOf = (color: string): number => {
  const channels = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16) / 255);
  const r = channels[0] ?? 0;
  const g = channels[1] ?? 0;
  const b = channels[2] ?? 0;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const span = max - min;
  if (max === r) return (((g - b) / span + 6) % 6) / 6;
  return max === g ? ((b - r) / span + 2) / 6 : ((r - g) / span + 4) / 6;
};

/**
 * 本局四个座位的颜色。
 *
 * 判据是「同一个回放重渲一次,颜色完全相同」:洗牌用的种子取自 `meta.seed`,不取随机数、
 * 不看渲染时间。有固定色的模型先占,其余从备用色里挑第一个与已占色**色相与距离都**拉开的。
 *
 * 备用池也要让着固定色:池子里 `#e852a0` 与 minimax 的洋红只差 5° 色相,不拦的话
 * 「minimax + 抽到这支的选手」会在场上变成两家粉红。
 *
 * 为什么不按座位号写死四色:换一局就换一批选手,而「座位 0 永远是粉红」没有任何含义。
 */
export const assignSeatColors = (
  players: readonly { readonly model: string }[],
  seed: number,
): readonly string[] => {
  const candidates: string[] = [...FALLBACK_COLORS];
  let state = seed >>> 0;
  for (let at = candidates.length - 1; at > 0; at -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const swap = state % (at + 1);
    const left = candidates[at] ?? "";
    candidates[at] = candidates[swap] ?? "";
    candidates[swap] = left;
  }
  const chosen = new Map<number, string>();
  const used = new Set<string>();
  players.forEach((player, seat) => {
    const known = KNOWN_COLORS[familyOf(player.model)];
    if (known !== undefined && !used.has(known)) {
      chosen.set(seat, known);
      used.add(known);
    }
  });
  const spare = candidates.filter((color) => !used.has(color));
  const apart = (color: string): boolean =>
    [...used].every((taken) => {
      const gap = Math.abs(hueOf(color) - hueOf(taken));
      return (
        Math.min(gap, 1 - gap) >= MIN_HUE_GAP && colorDistance(color, taken) >= MIN_SEAT_DISTANCE
      );
    });
  /** 与已占色最近的那一个的距离。 */
  const clearanceOf = (color: string): number =>
    Math.min(...[...used].map((taken) => colorDistance(color, taken)));
  players.forEach((_player, seat) => {
    if (chosen.has(seat)) return;
    const index = spare.findIndex(apart);
    // 挑不满时宁可退到「离已占色最远的那个」,也不退回池子头部随便拿一个:头部那个
    // 可能正好是最难分的。这个兼底只在固定色占了多席、可用色真不够时才会走到。
    const color =
      index >= 0
        ? spare[index]
        : spare.reduce<string | undefined>(
            (best, candidate) =>
              best === undefined || clearanceOf(candidate) > clearanceOf(best) ? candidate : best,
            undefined,
          );
    if (color === undefined) return;
    chosen.set(seat, color);
    used.add(color);
    spare.splice(spare.indexOf(color), 1);
  });
  return players.map((_player, seat) => chosen.get(seat) ?? NEUTRAL_COLOR);
};

export const seatsOf = (meta: ReplayMetaLine): readonly SeatView[] => {
  const colors = assignSeatColors(meta.players, meta.seed);
  return meta.players.map((player) => ({
    seat: player.seat,
    model: player.model,
    color: colors[player.seat] ?? NEUTRAL_COLOR,
  }));
};

/**
 * 一帧要画的一切。`tick` 是回放行本身(绘图直接按它的结构取值),其余是**派生**出来的显示事实。
 *
 * 事件的属主**不在回放行里**(`ReplayEvent` 只有 `kind` 与 `subjectId`),所以这里不假装有;
 * 需要属主的消费者(解说/字幕)按 `subjectId` 回查相邻 tick——`subjectOwnerOf` 就是这个回查。
 */
export type FrameView = {
  readonly index: number;
  readonly timeSec: number;
  readonly tick: ReplayTickLine;
  readonly seats: readonly SeatView[];
};

/**
 * 某个 `subjectId` 在 `tick`(及它之前一 tick)的属主:单位级取单位属主,点位级取点位属主,
 * 玩家级事件(座位号)取它自己。
 *
 * 死者只能从**上一 tick** 找回属主——`unit-destroyed` 那一帧单位已经不在表里了
 * (原型实测:c11 18/18、c5 189/189 都能从上 tick 找回)。
 */
export const subjectOwnerOf = (
  subjectId: number,
  tick: ReplayTickLine,
  previous: ReplayTickLine | undefined,
): number | undefined => {
  for (const line of [tick, previous]) {
    if (line === undefined) {
      continue;
    }
    const unit = line.units.find((candidate) => candidate.id === subjectId);
    if (unit !== undefined) {
      return unit.owner;
    }
    const site = line.sites.find((candidate) => candidate.id === subjectId);
    if (site !== undefined) {
      return site.owner >= 0 ? site.owner : undefined;
    }
  }
  // 玩家级事件(`economy-dead` / `player-eliminated` / `victory`)的 `subjectId` 就是座位号。
  return subjectId >= 0 && subjectId < 4 ? subjectId : undefined;
};

/** 终局视图:`result` 行缺失时返回 undefined(画面按「终局未知」处理,不编造)。 */
export const resultOf = (
  lines: readonly { readonly type: string }[],
): ReplayResultLine | undefined =>
  lines.findLast((line) => line.type === "result") as ReplayResultLine | undefined;
