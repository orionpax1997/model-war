/**
 * 战场绘制:一格一格画地形,再按回放坐标叠据点与单位。
 *
 * ── 为什么不用一张整图当底 ──
 *
 * 回放只记 `mapHash` 与单元坐标,地形真源是 `maps/*.json` 的字符网格。拿一张整图铺底,
 * 画面就和网格脱钩:换一张地图仍会画出旧地形,而画面上没有任何一处显示这是旧图。
 * 所以地形**逐格**从 `terrain` 生成,墙按 `#` 位置画,据点与单位按 `tick` 里的坐标画。
 *
 * ── 两套尺寸 ──
 *
 * 全部几何按**逻辑像素**(960×540)算,再整体 2× 最近邻放大到成片(1920×1080)。
 * 逻辑画布的整数坐标在放大后成为**双数**像素,像素画的边缘因此永远对齐,不会在半像素上
 * 糊出灰边。直接用 1920 坐标画,一条 1 px 的线会落在 0.5 上。
 *
 * ── 战场不是正方形 ──
 *
 * 中央战场区 754×540,把 64×64 压进去,于是一格 11.78×8.44 逻辑像素(**非正方**)。
 * 这是刻意的取舍:16:9 成片里放正方形战场要左右各留 420 px,而展位放不下 420。
 * 拉扁格子的代价是地形略扁,换来展位与战场同处一屏。
 */

import { createCanvas, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import type { MapDefinition } from "@model-war/replay";
import type { Paint } from "./draw.js";
import { paintArt, type Pack } from "./pixel-assets.js";
import { NEUTRAL_COLOR, type SeatView } from "./replay-frame.js";
import { isSilhouetteRole, paintUnit, UNIT_ART } from "./unit-art.js";

/** 成片尺寸(输出像素)。逻辑画布是它的一半。 */
export const FRAME_W = 1920;
export const FRAME_H = 1080;

/** 逻辑画布尺寸。所有几何常量都在这个坐标系里。 */
export const LOGIC_W = 960;
export const LOGIC_H = 540;

/** 每侧场外条宽度(逻辑像素)。2× 放大后是 206 输出像素。 */
export const SIDE = 103;

/** 中央战场宽度(逻辑像素):960 − 103×2 = 754。 */
export const ARENA_W = LOGIC_W - SIDE * 2;

export type Layout = {
  readonly width: number;
  readonly height: number;
  readonly side: number;
  readonly arenaWidth: number;
};

export const LAYOUT: Layout = {
  width: FRAME_W,
  height: FRAME_H,
  side: SIDE,
  arenaWidth: ARENA_W,
};

export type Battlefield = {
  /** 逻辑画布(960×540)的上下文。战场与地形画在这里,最后 2× 放大。 */
  readonly ctx: SKRSContext2D;
  /** 逻辑画布本身。 */
  readonly canvas: Canvas;
  readonly map: MapDefinition;
  readonly pack: Pack;
  readonly seats: readonly SeatView[];
  /** 格子在逻辑像素里的横/纵边长(754/64、540/64,非正方)。 */
  readonly cellW: number;
  readonly cellH: number;
  /** 格子边界表。原型逐格 paste 用的就是它。 */
  readonly boundX: readonly number[];
  readonly boundY: readonly number[];
};

/**
 * 边界表:Python 的 `round(i*W/64)` 是**半偶取整**,JS 的 `Math.round` 是半进。
 * 两者在 `.5` 处差一个像素,64 格 × 2 轴会累积成可见错位,所以显式实现半偶。
 */
const halfEven = (value: number): number => {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
};

export const boundsOf = (size: number, span: number): readonly number[] =>
  Array.from({ length: size + 1 }, (_, at) => halfEven((at * span) / size));

/** 一格的屏幕中心(逻辑像素)。所有回放坐标都必须走这里,保证与格子对齐。 */
export const cellCenter = (field: Battlefield, x: number, y: number): readonly [number, number] => {
  const left = field.boundX[x] ?? 0;
  const right = field.boundX[x + 1] ?? left;
  const top = field.boundY[y] ?? 0;
  const bottom = field.boundY[y + 1] ?? top;
  return [Math.floor((left + right) / 2), Math.floor((top + bottom) / 2)];
};

/** 座位号 → 颜色。座位表由 `seatsOf` 给,这里不做座位推断。 */
const colorOf = (field: Battlefield, owner: number): string | undefined =>
  owner < 0 ? undefined : field.seats.find((seat) => seat.seat === owner)?.color;

/** RGB + 亮度偏移 → css 颜色。地面逐像素的细小声噪走这里。 */
const cssOf = ([r, g, b]: readonly [number, number, number], delta: number): string =>
  `rgb(${String(Math.min(255, Math.max(0, r + delta)))},${String(Math.min(255, Math.max(0, g + delta)))},${String(Math.min(255, Math.max(0, b + delta)))})`;

/** `#rrggbb` + 透明度 → css 颜色。底光的渐变必须带 alpha,否则四团色块互相盖住。 */
const withAlpha = (color: string, alpha: number): string => {
  const channels = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));
  return `rgba(${String(channels[0] ?? 0)},${String(channels[1] ?? 0)},${String(channels[2] ?? 0)},${String(alpha)})`;
};

/**
 * 确定性伪随机:同一 (x,y,seed) 永远同值。
 * 不需要与 Python 的数列相同,只要「同一格永远长同一撮草」。
 */
const noise = (x: number, y: number, seed: number): number => {
  let state = Math.imul(x + 0x9e37, 0x85ebca6b) ^ Math.imul(y + 0x79b9, 0xc2b2ae35) ^ seed;
  state = Math.imul(state ^ (state >>> 15), 0x27d4eb2f);
  return ((state ^ (state >>> 13)) >>> 0) / 0xffffffff;
};

const grassOf = (pack: Pack): readonly [number, number, number] =>
  pack.manifest.terrain?.grass ?? [140, 185, 107];

/** 静态层:地面、道路、墙、植被。每局画一次,画在逻辑画布上。 */
export const createBackdrop = (field: Battlefield): Canvas => {
  const canvas = createCanvas(LOGIC_W, LOGIC_H);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;

  const grass = grassOf(field.pack);
  const road = field.pack.manifest.terrain?.road ?? [142, 157, 123];
  const roadEdge = field.pack.manifest.terrain?.roadEdge ?? [155, 172, 123];
  const [cx, cy] = cellCenter(field, 31, 31);
  const xLeft = cellCenter(field, 5, 31)[0];
  const xRight = cellCenter(field, 58, 31)[0];
  const yTop = cellCenter(field, 31, 6)[1];
  const yBottom = cellCenter(field, 31, 57)[1];

  // 地面:逐格填,格内**逐像素**按到十字主轴的距离上色。
  //
  // 为什么逐像素:离轴 ≤4 是路面、<5.5 是路肩、其余是草地——逐格填一种色会把过渡段
  // 画成台阶,逐像素才有一条平滑的路肩。
  for (let y = 0; y < field.map.size; y += 1) {
    for (let x = 0; x < field.map.size; x += 1) {
      const left = field.boundX[x] ?? 0;
      const top = field.boundY[y] ?? 0;
      const right = field.boundX[x + 1] ?? left;
      const bottom = field.boundY[y + 1] ?? top;
      for (let py = top; py < bottom; py += 1) {
        for (let px = left; px < right; px += 1) {
          const d = Math.min(
            Math.hypot(Math.max(xLeft - px, 0, px - xRight), py - cy),
            Math.hypot(px - cx, Math.max(yTop - py, 0, py - yBottom)),
          );
          const wobble = Math.sin(px * 0.031 + py * 0.018) + Math.cos(px * 0.021 - py * 0.039);
          const delta = Math.round(wobble * 2);
          const base = d <= 4 ? road : d < 5.5 ? roadEdge : grass;
          ctx.fillStyle = cssOf(base, delta);
          ctx.fillRect(px, py, 1, 1);
        }
      }

      // 草地点缀:每格 30% 一条 2 px 短线(离轴够远),1/3 再补一点亮。
      const [ax, ay] = cellCenter(field, x, y);
      if (Math.abs(ax - cx) <= 10 || Math.abs(ay - cy) <= 9) continue;
      if (noise(x, y, 83) > 0.3) continue;
      const width = right - left;
      const height = bottom - top;
      const ix = left + 1 + Math.round(noise(x, y, 84) * (width - 3));
      const iy = top + 1 + Math.round(noise(x, y, 85) * (height - 2));
      ctx.fillStyle = "rgb(119,164,88)";
      ctx.fillRect(ix, iy, 2, 1);
      if ((x + y) % 3 === 0) {
        ctx.fillStyle = "rgb(156,195,116)";
        ctx.fillRect(ix - 1, iy - 1, 1, 1);
      }
    }
  }

  // 道路虚线:低对比,没有刺眼的车道线。
  ctx.fillStyle = "rgb(167,176,138)";
  for (let x = xLeft + 5; x < xRight - 5; x += 16) {
    if (Math.abs(x - cx) > 13) ctx.fillRect(x, cy, 4, 1);
  }
  for (let y = yTop + 5; y < yBottom - 5; y += 16) {
    if (Math.abs(y - cy) > 13) ctx.fillRect(cx, y, 1, 4);
  }

  // 墙:逐格贴片,不沿墙身平铺。
  //
  // 每格一片:竖墙片 7 宽 ×(格高+1) 再转 90°,横墙片 14×6 或端帽 10×6。
  // 沿整条墙身平铺一块长片会让砖缝间距随墙长变化,而砖缝是这套素材最好认的特征。
  const walls = new Set<string>();
  for (let y = 0; y < field.map.size; y += 1) {
    for (let x = 0; x < field.map.size; x += 1) {
      if (field.map.terrain[y]?.[x] === "#") walls.add(`${String(x)},${String(y)}`);
    }
  }
  const isWall = (x: number, y: number): boolean => walls.has(`${String(x)},${String(y)}`);
  const stamp = (art: Canvas, x: number, y: number, shadow = true): void => {
    const left = Math.round(x - art.width / 2);
    if (shadow) {
      ctx.fillStyle = "rgba(39,57,38,0.31)";
      ctx.beginPath();
      ctx.ellipse(x, y + 1, Math.max(1, art.width / 2), 2, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.drawImage(art, left, Math.round(y - art.height + 1));
  };
  const wallKeys = [...walls]
    .map((key) => key.split(",").map(Number) as [number, number])
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  for (const [x, y] of wallKeys) {
    const [px, py] = cellCenter(field, x, y);
    const horizontal = isWall(x - 1, y) || isWall(x + 1, y);
    const vertical = isWall(x, y - 1) || isWall(x, y + 1);
    const cellH = (field.boundY[y + 1] ?? 0) - (field.boundY[y] ?? 0);
    if (vertical) {
      const art = paintArt(field.pack, "wall", {
        width: 7,
        height: cellH + 1,
        rotate: true,
      });
      if (art !== undefined) {
        // 底边贴格底减 1,与上下片各重叠 1 px:接缝不会在放大后裂出草色缝。
        ctx.drawImage(
          art,
          Math.round(px - art.width / 2),
          Math.round((field.boundY[y + 1] ?? 0) - art.height),
        );
      }
    }
    if (horizontal || !vertical) {
      const width = horizontal ? 14 : 10;
      const art = paintArt(field.pack, "wall", { width, height: 6 });
      if (art !== undefined) stamp(art, px, py + 3);
    }
  }

  // 植被:纯装饰,避开墙体与地图点位,不改变任何回放位置。
  const occupied = new Set(walls);
  for (const site of field.map.sites) occupied.add(`${String(site.x)},${String(site.y)}`);
  for (let y = 2; y < field.map.size - 2; y += 1) {
    for (let x = 2; x < field.map.size - 2; x += 1) {
      const nearEdge = Math.min(x, y, field.map.size - 1 - x, field.map.size - 1 - y) < 8;
      const chance = nearEdge ? 0.05 : 0.01;
      if (noise(x, y, 934) > chance) continue;
      const blocked = [
        [0, 0],
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ].some(([dx, dy]) => occupied.has(`${String(x + (dx ?? 0))},${String(y + (dy ?? 0))}`));
      if (blocked) continue;
      const [px, py] = cellCenter(field, x, y);
      if (Math.abs(px - cx) < 15 || Math.abs(py - cy) < 12) continue;
      const role = noise(x, y, 935) < 0.66 ? "bush" : "rock";
      const art = paintArt(field.pack, role, {
        width: 5 + Math.round(noise(x, y, 936) * 4),
        height: 5,
        flip: x % 2 === 1,
      });
      if (art !== undefined) stamp(art, px, py + 1, false);
    }
  }

  return canvas;
};

/**
 * 没有剪影的兵种(只剩农民)仍走素材的请求尺寸。
 *
 * 农民在实际渲染路径上恒由动效层手绘(`skipWorkers`),这条只为「不带动效层的单帧绘图」
 * 保留:那种画法要能画出回放那一格的画面,而不是少一个人。
 */
const ART_SCALE: Readonly<Record<string, { readonly width: number; readonly height: number }>> = {
  worker: { width: 14, height: 9 },
};

/**
 * 单位脚点在逻辑画布里的位置:脚 = 格心 + 2,再夹进战场内,贴边的单位不被裁掉。
 *
 * 两个绘图层共用这一条:剪影与素材都从这里落地,所以换兵种不会顺手挪半格。
 */
export const footOf = (
  field: Battlefield,
  cx: number,
  cy: number,
  width: number,
): readonly [number, number] => [
  Math.max(width / 2, Math.min(LOGIC_W - (width + 1) / 2, cx)),
  Math.max(1, Math.min(LOGIC_H - 3, cy + 2)),
];

/** 底光半径(逻辑像素)。成片是它的 2 倍:36 px 直径,约合两格宽。 */
const GLOW_RADIUS = 9;
/** 纵向压扁比。格子本身是扁的,正圆底光会读成浮在空中的球。 */
const GLOW_SQUASH = 0.55;
/** 圆心透明度。高到能读出归属,又不至于把脚下的草染成一块纯色地皮。 */
const GLOW_ALPHA = 0.34;

/**
 * 单位脚下那团阵营色底光。
 *
 * 仗打起来一屏几十个人,一个兵只有十来像素高,衣裳上那几颗阵营色像素在缩略尺寸下读不出
 * 归属;脚下一团光是画面上最大的一块颜色,「这是谁的人」靠它一眼就分得出来。
 *
 * 三个几何都是刻意的:
 *
 * - 圆心落在**脚点**而不是格心:光贴地。落在格心会把上半圈压在身上,人染成一块色斑。
 * - 压成椭圆(纵半径 55%):鬼影是贴着地面的,正圆会因为格子本身是扁的而显得浮起来。
 * - 径向渐变而不是实心圆:硬边读成一块地皮,渐变才像光。
 *
 * 画在据点与单位**之前**:底光属于地面,谁站上去都盖得住它。
 * 无主单位不画:灰光会读成「这里有个人,但中立」,而它本来就不该被强调。
 */
const paintUnitGlows = (field: Battlefield, paint: Paint): void => {
  const { ctx } = field;
  for (const unit of paint.view.tick.units) {
    // 农民也算:底光属于地面,跟「这张贴图由哪一层画」无关。启了 `skipWorkers` 就
    // 只给兵画、不给农民画,同一阵营的人一半有光一半没光,反而把归属读乱了。
    const color = colorOf(field, unit.owner);
    if (color === undefined) continue;
    // 底光跟着**插值后**的位置走,否则行进中会与剪影脱开半格。
    const moved = paint.motion?.get(unit.id);
    const [cx, cy] = moved?.cell ?? cellCenter(field, unit.x, unit.y);
    const [x, y] = footOf(field, cx, cy, 10);
    const glow = ctx.createRadialGradient(0, 0, 2, 0, 0, GLOW_RADIUS);
    glow.addColorStop(0, withAlpha(color, GLOW_ALPHA));
    glow.addColorStop(0.55, withAlpha(color, GLOW_ALPHA * 0.55));
    glow.addColorStop(1, withAlpha(color, 0));
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1, GLOW_SQUASH);
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(0, 0, GLOW_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
};

export const SITE_SCALE = {
  base: [34, 27],
  outpost: [14, 17],
  resource: [12, 10],
} as const;

/** 家的判据是地图上的起始基地,不是「此刻谁占着」——被夺走后它仍是一座家。 */
export const homeKeysOf = (map: MapDefinition): ReadonlySet<string> =>
  new Set(
    map.sites
      .filter((site) => site.kind === "base" && site.initialOwner !== null)
      .map((site) => `${String(site.x)},${String(site.y)}`),
  );

/**
 * 一座身子该贴哪张图。家的判据见 `homeKeysOf`;动效层的描边扫亮必须与战场层贴同一张图,
 * 所以这条判断住在这里,两处共用。
 */
export const siteRoleOf = (
  map: MapDefinition,
  site: { readonly x: number; readonly y: number; readonly kind: string },
): "base" | "outpost" | "resource" => {
  if (site.kind === "resource") return "resource";
  return homeKeysOf(map).has(`${String(site.x)},${String(site.y)}`) ? "base" : "outpost";
};

/**
 * 动态层:据点、单位。每帧重画。按脚底 y 排序,越靠前越晚画。
 *
 * `paint.skipWorkers` 时战场层不画农民:动效层用农夫剪影(空手/抬镐/端篮)重画它们,
 * 同一个人不能出现两次。其余兵种仍由这里画。
 *
 * 战斗单位**不再走素材贴图**:`unit-art.ts` 手绘点阵,画在同一张逻辑画布上。理由不是
 * 画风偏好——远程与骑兵根本没有贴图,受伤时只剩一条浮空血条。四类单位因此统一:同一张脸、
 * 同一套朝向、阵营色只染衣裳。
 */
export const drawBattlefield = (field: Battlefield, paint: Paint): void => {
  const { ctx } = field;
  const { tick } = paint.view;

  // 底光属于地面,在地形之上、所有实体之下。
  paintUnitGlows(field, paint);

  type Layer = {
    readonly y: number;
    readonly order: number;
    readonly draw: () => void;
  };
  const layers: Layer[] = [];

  for (const site of tick.sites) {
    const [cx, cy] = cellCenter(field, site.x, site.y);
    const role = siteRoleOf(field.map, site);
    const [w, h] = SITE_SCALE[role];
    const color = colorOf(field, site.owner);
    layers.push({
      y: cy,
      order: 0,
      draw: () => {
        const art = paintArt(field.pack, role, {
          width: w,
          height: h,
          ...(color === undefined ? {} : { color }),
        });
        if (art === undefined) return;
        // 脚底 = 格心下 2;贴边行夹进战场内,剪影不被裁掉。
        const foot = Math.max(art.height - 1, Math.min(LOGIC_H - 3, cy + 2));
        const drawX = Math.max(art.width / 2, Math.min(LOGIC_W - (art.width + 1) / 2, cx));
        ctx.fillStyle = "rgba(39,57,38,0.31)";
        ctx.beginPath();
        ctx.ellipse(drawX, foot + 1, Math.max(1, art.width / 2), 2, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.drawImage(art, Math.round(drawX - art.width / 2), Math.round(foot - art.height + 1));
      },
    });
  }

  for (const unit of tick.units) {
    if (paint.skipWorkers === true && unit.type === "worker") continue;
    // 行进插值只改「画在哪」:脚点取插值后的格心,画起来连续;抬升只作用在剪影上。
    const moved = paint.motion?.get(unit.id);
    const [cx, cy] = moved?.cell ?? cellCenter(field, unit.x, unit.y);
    const lift = moved?.lift ?? 0;
    const color = colorOf(field, unit.owner);
    // 朝向的记忆在 `motion.ts`:行进时取这一步的方向,停下时取上一次的方向。
    // 两者都缺(从没横向走过)时朝右——与素材贴图的默认朝向一致。
    const stepped = moved?.facing ?? 0;
    const facing = stepped === 0 ? (paint.facing?.get(unit.id) ?? 1) : stepped;
    const silhouette = isSilhouetteRole(unit.type)
      ? {
          role: unit.type,
          color: color ?? NEUTRAL_COLOR,
          phase: moved?.phase ?? 0,
          walk: moved !== undefined,
          facing,
        }
      : undefined;
    const size =
      silhouette === undefined
        ? (ART_SCALE[unit.type] ?? { width: 10, height: 10 })
        : UNIT_ART[silhouette.role];
    layers.push({
      // 排序也用插值后的脚点 y:否则行进中前后遮挡会闪一下。
      y: cy,
      order: 1,
      draw: () => {
        const at = footOf(field, cx, cy, size.width);
        if (silhouette !== undefined) {
          paintUnit(ctx, silhouette, [at[0], at[1] - lift]);
          return;
        }
        const art = paintArt(field.pack, unit.type, {
          width: size.width,
          height: size.height,
          ...(color === undefined ? {} : { color }),
        });
        if (art === undefined) return;
        ctx.fillStyle = "rgba(39,57,38,0.31)";
        ctx.beginPath();
        ctx.ellipse(at[0], at[1] + 1, art.width / 2, 2, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.drawImage(
          art,
          Math.round(at[0] - art.width / 2),
          Math.round(at[1]) - art.height + 1 - lift,
        );
      },
    });
  }

  layers.sort((a, b) => a.y - b.y || a.order - b.order);
  for (const layer of layers) layer.draw();
};

// ---------------------------------------------------------------------------
// 场外浅溪:左/右各一张烘焙贴图(`pack.json` 的 `creekLeft`/`creekRight`)。
// ---------------------------------------------------------------------------

/**
 * 两侧浅溪是**素材**,不是逐次生成。
 *
 * 程序化生成听起来更「纯」,但每次都要重算 103×540 的逐像素距离场、620 次草簇抽样与
 * 8 个石块贴图;这些数与地形无关,同一套主题每次都是同一张图。既然结果确定,就该像石板、
 * 墙片一样烘焙成文件:装载一次、逐帧贴一张 206×1080 的图。
 *
 * 贴图是**输出像素**尺寸,直接画在成片坐标里——它已含 2× 放大后的细节,再走逻辑层会
 * 二次放大成糊块。
 */
export const creekArt = (
  field: Battlefield,
): {
  readonly left: Canvas | undefined;
  readonly right: Canvas | undefined;
} => {
  // 贴图是 `Image`(`PackImage.image`),不能当 `Canvas` 用。它只被 `drawImage` 贴,
  // 而 `drawImage` 收 `Image` 也行——类型收窄到两者共有的那点能力,不再强转。
  const of = (role: string): Canvas | undefined =>
    field.pack.art(role)?.image as unknown as Canvas | undefined;
  return { left: of("creekLeft"), right: of("creekRight") };
};
