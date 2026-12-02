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

/** 四个座位的颜色。座位号 → 颜色是**显示**约定(与规则无关),顺序即座位号。 */
export const SEAT_COLORS = ["#e74c3c", "#3498db", "#2ecc71", "#f1c40f"] as const;

/** 中立点位/无名属主的颜色。 */
export const NEUTRAL_COLOR = "#8a8f98";

/** 一条产线/单位的形状取自回放,这里只做座位号到颜色的映射。 */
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
};

export const seatsOf = (meta: ReplayMetaLine): readonly SeatView[] =>
  meta.players.map((player) => ({
    seat: player.seat,
    model: player.model,
    color: colorOfSeat(player.seat),
  }));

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
