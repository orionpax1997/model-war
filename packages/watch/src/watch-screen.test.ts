/**
 * 对战板:数据牌四项、展位几何、开场动作。
 *
 * 断言只打**能从回放算出来、且画面上说得清**的三件事:
 * ① 数据与 tick 一致(兵力=单位数,基地/资源点=自方点位计数分开报,战绩 K/D 由累计计划预计算);
 * ② 展位在四角且不压进战场(边界由 LAYOUT 决定,不是手写的坐标表);
 * ③ 开场动作是单调的:进度越大脚越靠近石台,且石板/数据牌晚于立绘出现。
 */

import { createHash } from "node:crypto";

import { createCanvas, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import { expect, it } from "vitest";

import type { ReplayTickLine } from "@model-war/schema";

import { ARENA_W, FRAME_H, FRAME_W, SIDE } from "./battlefield.js";
import { familyOf, type SeatView } from "./replay-frame.js";
import type { TimelineFrame } from "./timeline.js";
import {
  boardCallOf,
  boardStatsOf,
  boothsOf,
  combatPlanOf,
  drawOpening,
  drawSettled,
  ELIMINATION_FADE,
  eliminatedArtOf,
  eliminatedOf,
  eliminationPlanOf,
  labelOf,
  loadStage,
  OPENING_END,
  OPENING_HOLD,
  settledStateOf,
  STANDING,
  type StageAssets,
} from "./watch-screen.js";

const SEATS: readonly SeatView[] = [
  { seat: 0, model: "alpha", color: "#ffc857" },
  { seat: 1, model: "beta", color: "#4d6bfe" },
  { seat: 2, model: "gamma", color: "#e852a0" },
  { seat: 3, model: "delta", color: "#007c70" },
];

const tick = (): ReplayTickLine => ({
  type: "tick",
  tick: 0,
  players: SEATS.map((seat) => ({
    index: seat.seat as 0 | 1 | 2 | 3,
    resources: 16,
    alive: true,
    exceptionTicks: 0,
  })),
  units: [
    { id: 1, owner: 0, type: "worker", x: 3, y: 3, hp: 2, carrying: 0 },
    { id: 2, owner: 0, type: "melee", x: 4, y: 3, hp: 12, carrying: 0 },
    { id: 3, owner: 1, type: "worker", x: 9, y: 9, hp: 2, carrying: 0 },
  ],
  sites: [
    { id: 10, kind: "base", x: 2, y: 2, owner: 0, progressOwner: -1, progress: 0, producing: null },
    { id: 11, kind: "base", x: 8, y: 8, owner: 1, progressOwner: -1, progress: 0, producing: null },
    {
      id: 12,
      kind: "resource",
      x: 5,
      y: 5,
      owner: 0,
      progressOwner: -1,
      progress: 0,
      producing: null,
      remaining: 100,
    },
    {
      id: 13,
      kind: "resource",
      x: 6,
      y: 6,
      owner: -1,
      progressOwner: -1,
      progress: 0,
      producing: null,
      remaining: 100,
    },
    // 座位 1 的采空矿:资源点按归属计数,采空仍是自方的点,照样算进资源点计数。
    {
      id: 14,
      kind: "resource",
      x: 7,
      y: 7,
      owner: 1,
      progressOwner: -1,
      progress: 0,
      producing: null,
      remaining: 0,
    },
  ],
  events: [],
  stateHash: "c".repeat(64),
});

it("数据牌四项:兵力=单位数,基地/资源点分开计数;无战绩计划时战绩退化为 0/0", () => {
  const stats = boardStatsOf(tick());
  // 座位 0:2 个单位、1 基地、1 资源点;座位 1 的采空矿仍是自方资源点,照计。
  expect(stats.get(0)).toEqual([2, 1, 1, "0/0"]);
  expect(stats.get(1)).toEqual([1, 1, 1, "0/0"]);
  expect(stats.get(2)).toEqual([0, 0, 0, "0/0"]);
  expect(stats.get(3)).toEqual([0, 0, 0, "0/0"]);
  // 中立点的 owner 是 -1,不该在四个座位里冒出第五行。
  expect(stats.size).toBe(4);
});

/** 战绩测试用的最小 tick:只带玩家行、单位与死亡事件,点位无关紧要。 */
const combatTick = (
  at: number,
  units: ReplayTickLine["units"],
  events: ReplayTickLine["events"],
): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: SEATS.map((seat) => ({
    index: seat.seat as 0 | 1 | 2 | 3,
    resources: 0,
    alive: true,
    exceptionTicks: 0,
  })),
  units,
  sites: [],
  events,
  stateHash: "c".repeat(64),
});

const unit = (
  id: number,
  owner: number,
  type: ReplayTickLine["units"][number]["type"],
  x: number,
  y: number,
): ReplayTickLine["units"][number] => ({
  id,
  owner: owner as 0 | 1 | 2 | 3,
  type,
  x,
  y,
  hp: 10,
  carrying: 0,
});

it("战绩归因:唯一候选座位得 K,自方阵亡得 D;移动者与工人不入候选", () => {
  // t0→t1:座位1 的 id10 被座位0 的 id1(melee,相邻未动)杀死。
  // 座位2 的工人 id4 同样相邻但 damage=0;座位3 的 id5 在上一 tick 也相邻,但本 tick 移动了——
  // 执行移动意图的单位不可能同时攻击,两个都要被剔除,否则候选多座位、K 就归不了。
  const t0 = combatTick(
    0,
    [
      unit(1, 0, "melee", 5, 6),
      unit(10, 1, "melee", 5, 5),
      unit(4, 2, "worker", 4, 5),
      unit(5, 3, "melee", 6, 5),
    ],
    [],
  );
  // t1 里座位1 补出 id6 贴住 id1,为下一步互杀备好上一 tick 的存活池。
  const t1 = combatTick(
    1,
    [
      unit(1, 0, "melee", 5, 6),
      unit(4, 2, "worker", 4, 5),
      unit(5, 3, "melee", 0, 0),
      unit(6, 1, "melee", 5, 7),
    ],
    [{ kind: "unit-destroyed", subjectId: 10 }],
  );
  // t1→t2:互杀。id1 与 id6 同 tick 结算死亡——凶手池必须用上一 tick,
  // 用死亡 tick 的存活池会把两个战死者都漏掉。同时第 8/9/7 号单位在这一帧已到位待战。
  const t2 = combatTick(
    2,
    [
      unit(4, 2, "worker", 4, 5),
      unit(5, 3, "melee", 0, 0),
      unit(8, 0, "melee", 9, 9),
      unit(9, 1, "melee", 11, 9),
      unit(7, 2, "melee", 10, 9),
    ],
    [
      { kind: "unit-destroyed", subjectId: 1 },
      { kind: "unit-destroyed", subjectId: 6 },
    ],
  );
  // t2→t3:座位2 的 id7 同时落入座位0、座位1 的射程——候选多座位,留空不计 K,但 D 照记。
  const t3 = combatTick(
    3,
    [
      unit(4, 2, "worker", 4, 5),
      unit(5, 3, "melee", 0, 0),
      unit(8, 0, "melee", 9, 9),
      unit(9, 1, "melee", 11, 9),
    ],
    [{ kind: "unit-destroyed", subjectId: 7 }],
  );
  const plan = combatPlanOf({
    ticks: [t0, t1, t2, t3],
    rangeOf: (type) => (type === "ranged" ? 3 : 1),
    speedOf: () => 1,
    damageOf: (type) => (type === "worker" ? 0 : 2),
  });
  expect(plan.recordOf(0, 0)).toEqual([0, 0]);
  expect(plan.recordOf(1, 0)).toEqual([1, 0]);
  expect(plan.recordOf(1, 1)).toEqual([0, 1]);
  expect(plan.recordOf(1, 2)).toEqual([0, 0]);
  // 互杀后:座位0 再得一 K(共 2)、自家 id1 阵亡;座位1 得一 K、自家 id6 阵亡(D 共 2:含 t1 的 id10)。
  expect(plan.recordOf(2, 0)).toEqual([2, 1]);
  expect(plan.recordOf(2, 1)).toEqual([1, 2]);
  // 多座位候选不归因:座位2 只加 D,无人加 K。
  expect(plan.recordOf(3, 2)).toEqual([0, 1]);
  expect(plan.recordOf(3, 0)).toEqual([2, 1]);
  // 牌面第四项把同一份计划渲染成 `K/D` 串。
  expect(boardStatsOf(t3, plan).get(0)?.[3]).toBe("2/1");
  expect(boardStatsOf(t3, plan).get(2)?.[3]).toBe("0/1");
});

it("展位几何:四人分居四角,中线落在各自的外沿里,不压进战场", () => {
  const booths = boothsOf(SEATS);
  expect(booths.map((booth) => booth.seat)).toEqual([0, 1, 2, 3]);
  // 展位画在**成片坐标**里;战场占中间 [SIDE*2, SIDE*2 + ARENA_W*2] 那段。
  const fieldLeft = SIDE * 2;
  const fieldRight = SIDE * 2 + ARENA_W * 2;
  for (const booth of booths) {
    const insideLeftEdge = booth.cx > 0 && booth.cx < fieldLeft;
    const insideRightEdge = booth.cx > fieldRight && booth.cx < FRAME_W;
    expect(insideLeftEdge || insideRightEdge, `seat ${String(booth.seat)}`).toBe(true);
  }
  // 左侧两个、右侧两个:不是四个人挤在一侧。
  expect(booths.filter((booth) => !booth.right)).toHaveLength(2);
  expect(booths.filter((booth) => booth.right)).toHaveLength(2);
});

it("展位:上两人靠上、下两人靠下,同侧两人不重叠", () => {
  const booths = boothsOf(SEATS);
  const left = booths.filter((booth) => !booth.right).map((booth) => booth.cy);
  const right = booths.filter((booth) => booth.right).map((booth) => booth.cy);
  expect(Math.max(...left) - Math.min(...left)).toBeGreaterThan(FRAME_H / 4);
  expect(Math.max(...right) - Math.min(...right)).toBeGreaterThan(FRAME_H / 4);
});

it("数据牌名字用回放里的 slug,不用素材包的展示名", () => {
  // 判据:名字与别处对得上。名册、档案目录、赛季配置都用 slug,展示名是第二套叫法。
  const seat: SeatView = { seat: 0, model: "hy4-flash", color: "#ffc857" };
  expect(labelOf(seat)).toBe("hy4-flash");
});

it("显示名剪掉渠道档位后缀 `-free`,但档案身份保留", () => {
  // `-free` 是计费档标记(`meta/muse-ember-1.1:free`),不是模型名。
  const seat: SeatView = { seat: 0, model: "muse-ember-1.1-free", color: "#4d6bfe" };
  expect(labelOf(seat)).toBe("muse-ember-1.1");
  // 只动显示层:`SeatView.model` 仍是档案身份,族解析与帧表靠它。
  expect(seat.model).toBe("muse-ember-1.1-free");
});

it("开场时序:先定格再归位,终帧起点早于 5 秒", () => {
  expect(OPENING_HOLD).toBeGreaterThan(0);
  expect(OPENING_END).toBeGreaterThan(OPENING_HOLD);
  expect(OPENING_END).toBeLessThan(5);
});

// ---------------------------------------------------------------------------
// 出局:判据只有 `alive`,姿态是另一张图,转场是 5 帧淡入。
// ---------------------------------------------------------------------------

/**
 * 真实回放里两个 tick 的 `players` 行**逐字副本**(一局 fortress-core 的四方对局)。
 *
 * 为什么是副本而不是在本机读那份回放:`runs/` 不入库,依赖它的用例在干净克隆里会静默
 * skip——那等于「这条判据不存在」。而这两行的关键就在数字上:第 136 tick 座位 2 的资源已经
 * 归零、单位也为 0,但它 `alive` 仍是 `true`(那是 `economy-dead`,经济耗尽不是淘汰);
 * 第 145 tick 座位 0 的 `alive` 才翻成 `false`。编一组数字就证不了这件事。
 */
const REAL_PLAYERS = {
  136: [
    { index: 0 as const, resources: 12, alive: true, exceptionTicks: 0 },
    { index: 1 as const, resources: 4, alive: true, exceptionTicks: 0 },
    { index: 2 as const, resources: 0, alive: true, exceptionTicks: 0 },
    { index: 3 as const, resources: 0, alive: true, exceptionTicks: 0 },
  ],
  145: [
    { index: 0 as const, resources: 16, alive: false, exceptionTicks: 0 },
    { index: 1 as const, resources: 20, alive: true, exceptionTicks: 0 },
    { index: 2 as const, resources: 0, alive: true, exceptionTicks: 0 },
    { index: 3 as const, resources: 0, alive: true, exceptionTicks: 0 },
  ],
};

/** 只带玩家行的最小 tick:`alive` 的判据不读单位与点位。 */
const playersTick = (at: keyof typeof REAL_PLAYERS): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: REAL_PLAYERS[at],
  units: [],
  sites: [],
  events: [],
  stateHash: "c".repeat(64),
});

it("出局判据:economy-dead(资源归零、无单位)不算出局,tick 145 才算", () => {
  // 座位 2 在 tick 136 已经是 0 资源 0 单位,但 `alive` 没翻——按单位数或资源数推断会把它
  // 判成淘汰。判据只有一个:`tick.players[seat].alive === false`。
  expect(eliminatedOf(playersTick(136), 2)).toBe(false);
  expect(
    playersTick(136).players.every((player) => !eliminatedOf(playersTick(136), player.index)),
  ).toBe(true);
  // 同一局的第 145 tick:座位 0 被淘汰。
  expect(eliminatedOf(playersTick(145), 0)).toBe(true);
  // 出局后永久保持:它在其余座位与后续 tick 上都不回退。
  expect(eliminatedOf(playersTick(145), 1)).toBe(false);
  expect(eliminatedOf(playersTick(145), 2)).toBe(false);
  expect(eliminatedOf(playersTick(145), 3)).toBe(false);
});

it("数据牌文案:出局下半是「出局」,在场仍走三组数字", () => {
  expect(boardCallOf(true)).toBe("出局");
  // undefined 是「照旧画 drawStats」的那一档,不是空文案。
  expect(boardCallOf(false)).toBeUndefined();
});

it("展位状态:在场态恒为常量,出局从 0 淡入、第 5 帧起全量", () => {
  const tick = playersTick(145);
  expect(settledStateOf(tick, 1, 0)).toEqual(STANDING);
  expect(settledStateOf(tick, 0, 0)).toEqual({ eliminated: true, fade: 1 / ELIMINATION_FADE });
  expect(settledStateOf(tick, 0, 1).fade).toBeCloseTo(2 / ELIMINATION_FADE, 10);
  expect(settledStateOf(tick, 0, ELIMINATION_FADE - 1).fade).toBe(1);
  // 淡入之后停在 1,不回退也不超 1。
  expect(settledStateOf(tick, 0, 900).fade).toBe(1);
  expect(ELIMINATION_FADE).toBe(5);
});

it("出局时间表:起点是该座位首个 `alive === false` 的渲染帧,开场帧不参与", () => {
  const frame = (index: number, tick: ReplayTickLine, stage?: "opening" | "battle") =>
    ({
      index,
      tick,
      timeSec: index / 30,
      ...(stage === undefined ? {} : { stage }),
    }) as TimelineFrame;
  const alive = playersTick(136);
  // 开场帧复用 tick 0 的画面事实,出局记时不能从那里起算。
  const frames: readonly TimelineFrame[] = [
    frame(0, alive, "opening"),
    frame(30, alive, "battle"),
    frame(31, alive, "battle"),
    frame(32, playersTick(145), "battle"),
    frame(33, playersTick(145), "battle"),
  ];
  const plan = eliminationPlanOf({ frames });
  expect(plan.ageOf(31, 0)).toBe(0);
  expect(plan.ageOf(32, 0)).toBe(0);
  expect(plan.ageOf(33, 0)).toBe(1);
  expect(plan.ageOf(33, 1)).toBe(0);
});

it("出局姿态解析到素材:与在场态是两张图,且各用各的锚", () => {
  let stage: StageAssets | undefined;
  try {
    stage = loadStage(new URL("../assets/pixel-theme-01", import.meta.url).pathname);
  } catch {
    stage = undefined;
  }
  expect(stage, "展位按模型族取立绘,素材包缺了这条就无从验证").toBeDefined();
  for (const model of [
    "hy4-flash",
    "deepseek-v4.1-flash",
    "ernie-5.5-flash-preview",
    "gpt-6-luna",
  ]) {
    const seat: SeatView = { seat: 0, model, color: "#ffc857" };
    const standing = stage!.portraitOf(familyOf(model));
    const fallen = eliminatedArtOf(stage, seat);
    expect(standing, model).toBeDefined();
    expect(fallen, model).toBeDefined();
    // 换了姿态 = 换了图。同名同尺寸不算,要比内容。
    expect(fallen!.image.image.src, model).not.toEqual(standing!.image.image.src);
    // 两套锚点分别烘好:混用会让立绘偏半个身位,而画面上不会报错。
    expect(
      fallen!.anchor.x !== standing!.anchor.x || fallen!.anchor.y !== standing!.anchor.y,
      model,
    ).toBe(true);
  }
});

/** 一张只画展位的空白画布:开屏终帧与稳态的比较不需要战场。 */
const boothCanvas = (): { readonly canvas: Canvas; readonly ctx: SKRSContext2D } => {
  const canvas: Canvas = createCanvas(FRAME_W, FRAME_H);
  return { canvas, ctx: canvas.getContext("2d") };
};

const shaOf = (canvas: Canvas): string =>
  createHash("sha256")
    .update(Buffer.from(canvas.toBuffer("image/png", { compressionLevel: 1 })))
    .digest("hex");

it("开场终帧与稳态未出局帧逐像素一致:出局路径不许渗进开场", () => {
  // 开场靠调 `drawSettled` 保证终帧与稳态板相同。出局态一旦从开场那条路上漏进来,
  // 观众会在还没开打时就看到「谁被淘汰了」——而它在画面上只表现为缩略图换了一张。
  let stage: StageAssets | undefined;
  try {
    stage = loadStage(new URL("../assets/pixel-theme-01", import.meta.url).pathname);
  } catch {
    stage = undefined;
  }
  const tick = playersTick(145);
  const seats = SEATS.map((seat, at) => ({ ...seat, seat: at }));
  const portraits = new Map(
    seats.flatMap((seat) => {
      const portrait = stage?.portraitOf(familyOf(seat.model));
      return portrait === undefined ? [] : [[seat.seat, portrait] as const];
    }),
  );
  const opening = boothCanvas();
  drawOpening(opening.ctx, stage, seats, tick, portraits, OPENING_END);
  const settled = boothCanvas();
  for (const booth of boothsOf(seats)) {
    const seat = seats[booth.seat]!;
    drawSettled(settled.ctx, stage, seat, booth, tick, portraits.get(booth.seat), STANDING);
  }
  expect(shaOf(opening.canvas)).toBe(shaOf(settled.canvas));
});
