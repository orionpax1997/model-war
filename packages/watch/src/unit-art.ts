/**
 * 三类战斗单位的**手绘点阵剪影**:近战 A(直剑圆盾)、远程 B(轻弩)、骑兵 A(轻装骑手)。
 *
 * ── 为什么是点阵,而不是素材贴图 ──
 *
 * 农民早就只能手绘:空手/抬镐/端篮三态在素材里没有,剪影是全片唯一的外观
 * (`battle-fx-draw.ts` 的 `drawFarmer`)。近战原来有一张 `melee.png`,远程与骑兵则**完全
 * 没有图**,受伤时只剩一条浮空血条——那不是画风问题,是同一支军队里三个兵种看不见。
 * 于是四类单位统一走点阵:同一张脸、同一套朝向、阵营色只染衣裳。
 *
 * ── 尺寸为什么刚好接得上农民 ──
 *
 * 这里画在**逻辑画布**上,1 个点 = 1 逻辑像素;逻辑画布随后 2× 最近邻放大成片,于是这
 * 1 个点恰好是成片的 2 像素——与 `drawFarmer` 那个 2 像素 `box` 完全同密度、同对齐。
 * 两个图层各自手绘,得到的却是同一套像素。
 *
 * ── 动作从哪来 ──
 *
 * 只做回放能证明的两件事:站着、走过去。受击由动效层的血条表达,攻击**不画**——回放里没有
 * 攻击者与弹道(`{kind, subjectId}`),演一个挥剑就是编造一件没发生的事。
 *
 * 步态相位由 `motion.ts` 给:同一条行进链上逐帧累加,所以支撑脚换脚的时刻与位移同步,
 * 不会出现「人往前飘、脚在原地切姿势」。步兵与骑兵都是**一 tick 一轮**:步兵一 tick 走一格
 * (一轮 6 帧),骑兵一 tick 走两格(同样 6 帧)。骑兵一轮内的位移是两格,步态周期因此按
 * 地面速度定,不按格数定——否则腿比地面慢一倍。短腾空只在轮内一帧抬身。
 */

import type { SKRSContext2D } from "@napi-rs/canvas";
import type { ReplayUnitType } from "@model-war/schema";

import { BRASS, INK, shadeOf, SKIN, WHEAT } from "./unit-palette.js";

/** 会画剪影的兵种。农民不在此列:它在动效层由 `drawFarmer` 画。 */
export type UnitRole = "melee" | "ranged" | "cavalry";

const STRING = "#687c58";
const STEEL = "#c4cdc4";
const RUST = "#7e8f8f";
const HORSE = "#a97049";
const HOOF = "#70513f";
const WOOD = "#49362c";

/** 一个点(1 逻辑像素)。坐标取整,否则最近的放大把半个点糊成两格灰。 */
const dot = (ctx: SKRSContext2D, color: string, x: number, y: number): void => {
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x), Math.round(y), 1, 1);
};

/** 按字符行画点阵。`palette` 是字符 → 颜色,空格与未知字符透明。 */
const pixel = (
  ctx: SKRSContext2D,
  rows: readonly string[],
  x: number,
  y: number,
  palette: Readonly<Record<string, string>>,
): void => {
  rows.forEach((row, j) => {
    // 字形是 ASCII 点阵(字符 = 一个像素),所以逐位取下标而不是按码点迭代。
    for (let i = 0; i < row.length; i += 1) {
      const color = palette[row[i] ?? ""];
      if (color !== undefined) dot(ctx, color, x + i, y + j);
    }
  });
};

/** 一笔像素线:逐点铺,不依赖矢量抗锯齿。 */
const line = (
  ctx: SKRSContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: string,
): void => {
  const count = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let i = 0; i <= count; i += 1) {
    dot(ctx, color, x0 + ((x1 - x0) * i) / count, y0 + ((y1 - y0) * i) / count);
  }
};

/**
 * 一柄剑:`(x,y)` 是握把,`(dx,dy)` 是剑尖相对握把的偏移。
 *
 * 剑刃是钢色,**外面一圈墨线**:只画钢色会在草地上糊成一条浅绿,看不出那是金属。
 * 这也是原型里的画法——搬过来时不能省掉轮廓。
 */
const sword = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  dx: number,
  dy: number,
  palette: Readonly<Record<string, string>>,
): void => {
  const ink = palette["k"] ?? INK;
  const sx = x + Math.sign(dx);
  const sy = y + Math.sign(dy);
  const tx = x + dx;
  const ty = y + dy;
  for (const [ax, ay] of [
    [0, 1],
    [-1, 0],
    [1, 0],
    [0, -1],
  ] as const) {
    line(ctx, sx + ax, sy + ay, tx + ax, ty + ay, ink);
  }
  line(ctx, sx, sy, tx, ty, palette["m"] ?? STEEL);
  dot(ctx, palette["b"] ?? BRASS, sx, sy);
  dot(ctx, palette["s"] ?? SKIN, x, y);
};

const paletteOf = (color: string): Readonly<Record<string, string>> => ({
  k: INK,
  b: BRASS,
  l: WHEAT,
  t: STRING,
  m: STEEL,
  r: RUST,
  c: color,
  d: shadeOf(color),
  s: SKIN,
  h: HORSE,
  j: HOOF,
  w: WOOD,
});

// ---------------------------------------------------------------------------
// 字形
// ---------------------------------------------------------------------------

/** 近战 A 的身体(不含腿)。剑与盾另画,因为它们随走/站与朝向变。 */
const MELEE_BODY = [
  "...kkk....",
  "..kmmrk...",
  "..krkkk...",
  "...kssk...",
  "..kkcckk..",
  "..kcdcdk..",
  "..kddcck..",
  "...kddk...",
  "...kddk...",
];

/** 圆盾:**钢色**,不用阵营色——阵营色只染衣裳,盾是装备。 */
const SHIELD = [".kk.", "kmrk", "krrk", "krrk", ".kk."];

/** 远程 B 的身体(不含腿)。上身不前倾:走路只动腿。 */
const RANGED_BODY = [
  "...kkk....",
  "..kmmmk...",
  "..kmrkk...",
  "...kssk...",
  "...kcck...",
  "..kdcck...",
  "..kdcdk...",
  "...kddk...",
];

/** 弧形木弓(`b`/`l`)+ 绷紧的弦(`t`)+ 抵肩的弩身(`r`)。整把作为一个固定字形。 */
const CROSSBOW = [
  "..tkb...",
  "..t..kl.",
  "..t...b.",
  "kkrrrrbk",
  "..t...b.",
  "..t..kb.",
  "..tkb...",
];

/** 双腿并立(站着)。 */
const STAND = ["kdk.k", "kk.kk"];

/**
 * 骑兵 A 的马身 + 骑手。最后两行是马腿,行进时换成随相位摆动的四条腿。
 *
 * 阵营色只出现在骑手的衣裳(`c`/`d`)与马具的一小块;马是棕色的马,不是阵营色的马。
 */
export const CAVALRY_GLYPH: readonly string[] = [
  ".....kk.......",
  "....kmmk......",
  "....kmrk...kk.",
  ".....ksk..khk.",
  "....kcck.khwkk",
  "....kccsshwshk",
  ".kkkkcdkhhjhkk",
  "kwhhkcdhhjkk..",
  "kwhhkcchhjk...",
  ".kwhjjhhjjk...",
  "..kjjkkjjk....",
  "..khk..khk....",
  "..kk...kk.....",
];

// ---------------------------------------------------------------------------
// 步兵步态:支撑脚
// ---------------------------------------------------------------------------

/**
 * 一轮 6 帧的两只脚(相对脚点的位移)。
 *
 * 前三帧后脚撑住、前脚迈出去,后三帧换脚。**支撑脚的序列是 `1, 0, -1`**:身体每帧前进
 * 一格的三分之一,脚往回挪同样的量,于是它在画面上几乎不动——这就是「不滑步」的全部内容。
 */
export const INFANTRY_CYCLE = 6;

const plantedFeet = (phase: number): readonly (readonly [number, number])[] => {
  const step = ((phase % INFANTRY_CYCLE) + INFANTRY_CYCLE) % INFANTRY_CYCLE;
  const third = step % 3;
  const plant = [1, 0, -1][third] ?? 0;
  const swing = [-1, 0, 1][third] ?? 0;
  const lift = third === 1 ? -2 : -1;
  return step < 3
    ? [
        [-2 + plant, -1],
        [0 + swing, lift],
      ]
    : [
        [-2 + swing, lift],
        [0 + plant, -1],
      ];
};

/** 两条腿 + 两只靴尖。靴尖用暗色(shade)区分「这只脚在前面」。 */
const boots = (
  ctx: SKRSContext2D,
  phase: number,
  palette: Readonly<Record<string, string>>,
): void => {
  const ink = palette["k"] ?? INK;
  const shadow = palette["d"] ?? INK;
  plantedFeet(phase).forEach(([x, y], at) => {
    line(ctx, at === 0 ? -2 : 0, -2, x, y, ink);
    dot(ctx, ink, x + 1, y);
    if (y === -1) dot(ctx, shadow, x, -2);
  });
};

// ---------------------------------------------------------------------------
// 骑兵步态:B 方案 + 短腾空
// ---------------------------------------------------------------------------

/**
 * 一轮 8 个跑姿。每项是「后腿对 / 前腿对」各自的 `[摆幅, 抬蹄]`:两对**同向**摆,不是
 * 交替踏步——交替读起来是四足小跑,同向才是一匹马在跑。
 */
const HORSE_GAITS: readonly (readonly (readonly [number, number])[])[] = [
  [
    [-2, 0],
    [1, 1],
  ],
  [
    [-3, 0],
    [1, 1],
  ],
  [
    [-2, 0],
    [2, 0],
  ],
  [
    [-1, 1],
    [3, 0],
  ],
  [
    [0, 1],
    [2, 0],
  ],
  [
    [1, 0],
    [1, 0],
  ],
  [
    [0, 0],
    [0, 1],
  ],
  [
    [-1, 0],
    [0, 1],
  ],
];

/**
 * 骑兵一轮的帧数。8 个跑姿摊到 6 帧上:一 tick 一轮(0.20 秒 @30fps / 每 tick 6 帧),
 * 因为骑兵一 tick 走两格(`rulesets/` 的 `cavalry.speed = 2`)。
 *
 * 这个数必须跟着地面速度走。按 12 帧一轮(0.40 秒)画的话,一 tick 只跑完半个步态而马已经
 * 前进两格——腿比地面慢一倍,画面上就是滑步。
 */
export const CAVALRY_CYCLE = 6;

/**
 * 6 帧 → 8 个跑姿里的 6 个(均匀采样,并保住 `2` 那一帧的短腾空)。
 *
 * 从 8 帧压到 6 帧丢了 `5`(1/0, 1/0) 与 `6`(0/0, 0/1):`4 → 7` 是唯一一处跨两档的过渡,
 * 其余相邻两帧都是同一只腿连续挪一格。腾空帧不能丢——那是「在跑」而不是「在滑」的信号。
 */
const CAVALRY_PHASES: readonly number[] = [0, 1, 2, 3, 4, 7];

/** 短腾空的那一帧:整匹马(骑手一起)抬 1 个点,影子留在地上。 */
const HORSE_HOP = 2;

const gallop = (
  ctx: SKRSContext2D,
  phase: number,
  glyph: readonly string[],
  palette: Readonly<Record<string, string>>,
): void => {
  const step = CAVALRY_PHASES[((phase % CAVALRY_CYCLE) + CAVALRY_CYCLE) % CAVALRY_CYCLE] ?? 0;
  const hop = step === HORSE_HOP ? 1 : 0;
  for (const far of [true, false]) {
    const feet = HORSE_GAITS[far ? (step + 4) % 8 : step] ?? [];
    feet.forEach(([swing, rise], at) => {
      // 远侧腿比近侧腿后退一点、颜色更暗,四条腿才不叠成两条。
      const hip = (at === 0 ? -4 : 1) + (far ? 1 : 0);
      const knee = hip + Math.sign(swing);
      const hoof = hip + swing;
      const ground = -1 - rise - hop;
      const color = far ? (palette["w"] ?? WOOD) : (palette["k"] ?? INK);
      line(ctx, hip, -4 - hop, knee, -2 - hop, color);
      line(ctx, knee, -2 - hop, hoof, ground, color);
      dot(ctx, color, hoof + 1, ground);
    });
  }
  pixel(ctx, glyph.slice(0, -2), -6, -13 - hop, palette);
};

// ---------------------------------------------------------------------------
// 绘制入口
// ---------------------------------------------------------------------------

/** 一个兵种的点阵包围盒(逻辑像素)。影子半径与贴边夹取都用它。 */
export const UNIT_ART: Readonly<
  Record<UnitRole, { readonly width: number; readonly height: number; readonly shadow: number }>
> = {
  melee: { width: 10, height: 11, shadow: 4 },
  ranged: { width: 10, height: 10, shadow: 4 },
  cavalry: { width: 14, height: 13, shadow: 5.5 },
};

/** 哪些兵种走剪影。农民不在其中(动效层画)。 */
export const isSilhouetteRole = (type: ReplayUnitType): type is UnitRole =>
  type === "melee" || type === "ranged" || type === "cavalry";

export type UnitSilhouette = {
  readonly role: UnitRole;
  /** 阵营色。只染衣裳,不染盾、弓、马。 */
  readonly color: string;
  /** 行进相位,由 `motion.ts` 给;站着时不用。 */
  readonly phase: number;
  /** 这一帧是否在行进。站着的腿与行进的第一帧不同,所以它不能由相位推出。 */
  readonly walk: boolean;
  readonly facing: -1 | 1;
};

/**
 * 画一个单位。`at` 是**脚点**(逻辑像素),剪影以它为原点向上长。
 *
 * 阴影不跟着短腾空一起抬:马跳起来,影子还在地上。
 */
export const paintUnit = (
  ctx: SKRSContext2D,
  unit: UnitSilhouette,
  at: readonly [number, number],
): void => {
  const art = UNIT_ART[unit.role];
  const palette = paletteOf(unit.color);
  ctx.save();
  ctx.translate(at[0], at[1]);
  ctx.fillStyle = "rgba(39,57,38,0.31)";
  ctx.beginPath();
  ctx.ellipse(0, 0.5, art.shadow, 1.2, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.scale(unit.facing === -1 ? -1 : 1, 1);

  if (unit.role === "melee") {
    // 剑在肩线以下:站着时垂在身侧,不被读成「正在挥砍」。
    pixel(ctx, MELEE_BODY, -5, -11, palette);
    if (unit.walk) boots(ctx, unit.phase, palette);
    else pixel(ctx, STAND, -3, -2, palette);
    pixel(ctx, SHIELD, -5, -6, palette);
    line(ctx, 0, -6, 1, -5, palette["k"] ?? INK);
    sword(ctx, 1, -5, 4, 2, palette);
    return ctx.restore();
  }

  if (unit.role === "ranged") {
    pixel(ctx, RANGED_BODY, -5, -10, palette);
    if (unit.walk) boots(ctx, unit.phase, palette);
    else pixel(ctx, STAND, -3, -2, palette);
    // 抱弩:整把固定字形平移到胸前,不随腿动。扣发只在原型样片里演,正式渲染不演。
    line(ctx, -1, -5, 1, -3, palette["k"] ?? INK);
    pixel(ctx, CROSSBOW, 0, -7, palette);
    dot(ctx, palette["s"] ?? SKIN, 1, -3);
    return ctx.restore();
  }

  if (unit.walk) {
    gallop(ctx, unit.phase, CAVALRY_GLYPH, palette);
  } else {
    pixel(ctx, CAVALRY_GLYPH, -6, -13, palette);
  }
  ctx.restore();
};
