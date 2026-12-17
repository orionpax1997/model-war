/**
 * 把「回放事实」装配成「动效层可以直接播的计划」。
 *
 * 单帧绘图(`draw.ts`)只认这个计划:第 N 帧要画哪些瞬时动效、农民此刻什么姿态、哪些据点
 * 在推进、谁掉了血。装配发生在渲染开始时一次,逐帧取用是 O(存活数)。
 *
 * ── 为什么还要一层装配 ──
 *
 * 动效要两件绘图层不该自己找的东西:① 格子 → 成片像素的投影(来自 `battlefield.ts`)；
 * ② 占点动效要贴的那张**已涂装的据点贴图**与它的落点(与战场层同一套几何)。把这两样
 * 在装配期算好,绘图层就只吃坐标与颜色,可以单独测。
 */

import type { Canvas } from "@napi-rs/canvas";
import type { MapDefinition, ReplayTickLine } from "@model-war/replay";

import { LOGIC_H, LOGIC_W, SIDE, siteRoleOf, SITE_SCALE } from "./battlefield.js";
import type { ActiveCue, Cue, FxFrame, Point } from "./battle-fx.js";
import { cuesOf, fxStreamOf, planFx, statesOf, tickStateProviderOf } from "./battle-fx.js";
import type { CaptureArt } from "./battle-fx-draw.js";
import { silhouetteOf } from "./battle-fx-draw.js";
import type { MotionFrame } from "./motion.js";
import { paintArt, type Pack } from "./pixel-assets.js";
import { holdFramesOf, OPENING_FRAMES, outputFrameAt } from "./timeline.js";

/** 一条 `captured` 动效可以贴的剪影。 */
type Silhouette = { readonly art: CaptureArt };

export type FxPlan = {
  /** 第 N 帧的动效层。开场帧与结算停留帧没有条目(它们不触发动效)。 */
  readonly frameOf: (index: number) => FxFrame | undefined;
  /** 全部可推导的事实。音效自己也消费这一份,不另算一遍。 */
  readonly cues: readonly Cue[];
  /** 座位号 → 阵营色。 */
  readonly colors: ReadonlyMap<number, string>;
  /** 某条占点动效该贴的剪影;取不到时绘图层退化成脚下一圈环。 */
  readonly artOf: (cue: ActiveCue) => CaptureArt | undefined;
};

export type FxPlanInput = {
  readonly frames: readonly {
    readonly index: number;
    readonly tick: ReplayTickLine;
    readonly stage?: string;
  }[];
  readonly ticks: readonly ReplayTickLine[];
  readonly map: MapDefinition;
  readonly pack: Pack;
  readonly colors: ReadonlyMap<number, string>;
  /** 格子中心在逻辑画布里的坐标(与 `battlefield.ts` 的摆放一致)。 */
  readonly cellOf: (x: number, y: number) => readonly [number, number];
};

/**
 * 逻辑像素里的格心 → 成片像素里的脚点。
 *
 * 与战场层同一条公式:单位脚点 = `min(LOGIC_H-3, cy+2)`,再横移 `SIDE` 并 2× 放大。
 * 动效全在成片坐标里画,所以这里一次算完,不在绘图时反复换算。
 */
export const filmFootOf = (cx: number, cy: number): Point => ({
  x: (SIDE + cx) * 2,
  y: Math.min(LOGIC_H - 3, cy + 2) * 2,
});

/** 格子坐标 → 成片像素。 */
const projectorOf =
  (cellOf: FxPlanInput["cellOf"]) =>
  (cell: readonly [number, number]): Point =>
    filmFootOf(...cellOf(cell[0], cell[1]));

/** 这一帧的行进插值,换成成片坐标。`at` 是脚点;`lift` 是抬起高度(成片像素,= 逻辑 lift × 2)。 */
export type FilmMotion = ReadonlyMap<
  number,
  { readonly at: Point; readonly lift: number; readonly facing: -1 | 0 | 1 }
>;

/**
 * 逻辑像素的行进插值 → 成片像素。
 *
 * 动效层画在成片坐标里,而插值计划给的已经是格子中心(逻辑像素,不是格子索引)。
 * 换算只此一处:`footOf` 与 `projectorOf` 是同一条公式,所以农民剪影、血条与战场层贴的
 * 是同一个脚点;`lift` 乘 2 是逻辑像素 → 成片像素。
 */
export const filmMotionOf = (motion: MotionFrame | undefined): FilmMotion | undefined => {
  if (motion === undefined) return undefined;
  return new Map(
    [...motion].map(([unitId, step]) => [
      unitId,
      { at: filmFootOf(step.cell[0], step.cell[1]), lift: step.lift * 2, facing: step.facing },
    ]),
  );
};

/** 一座据点该贴哪张图、贴在哪——与 `drawBattlefield` 完全同一套几何。 */
const siteArtOf = (
  input: Pick<FxPlanInput, "map" | "pack" | "cellOf">,
  siteId: number,
  color: string | undefined,
): { readonly art: Canvas; readonly drawX: number; readonly foot: number } | undefined => {
  const site = input.map.sites.find((candidate) => candidate.id === siteId) ?? undefined;
  if (site === undefined) return undefined;
  const role = siteRoleOf(input.map, site);
  const [width, height] = SITE_SCALE[role];
  const art = paintArt(input.pack, role, {
    width,
    height,
    ...(color === undefined ? {} : { color }),
  });
  if (art === undefined) return undefined;
  const [cx, cy] = input.cellOf(site.x, site.y);
  const drawX = Math.max(art.width / 2, Math.min(LOGIC_W - (art.width + 1) / 2, cx));
  const foot = Math.max(art.height - 1, Math.min(LOGIC_H - 3, cy + 2));
  return { art, drawX, foot };
};

/**
 * 占点剪影按「tick:站点 id」缓存:同一处据点被反复夺走时,每次都取同一张已涂装图。
 *
 * 缓存有容量上限:超过就整表清空后重建——重涂是纯函数,清空只多花一次绘制时间,
 * 像素不变。没有上限时它随捕获次数把 Canvas 留到渲染结束(长局数百张,数 MB 起)。
 */
const SILHOUETTE_CACHE_LIMIT = 64;

const silhouetteCacheOf = (input: Pick<FxPlanInput, "map" | "pack" | "cellOf">) => {
  const cache = new Map<string, Silhouette | undefined>();
  return (cue: {
    readonly tick: number;
    readonly siteId?: number;
    readonly color?: string;
  }): Silhouette | undefined => {
    const key = `${String(cue.tick)}:${String(cue.siteId ?? -1)}`;
    const hit = cache.get(key);
    if (hit !== undefined || cache.has(key)) return hit;
    if (cache.size >= SILHOUETTE_CACHE_LIMIT) cache.clear();
    const site = cue.siteId === undefined ? undefined : siteArtOf(input, cue.siteId, cue.color);
    // 贴图左上角 → 成片坐标。贴图是逻辑像素,乘 2 与战场层的 2× 放大是同一件事。
    const made =
      site === undefined
        ? undefined
        : {
            art: silhouetteOf(site.art, {
              x: (SIDE + site.drawX - site.art.width / 2) * 2,
              y: (site.foot - site.art.height + 1) * 2,
            }),
          };
    cache.set(key, made);
    return made;
  };
};

/**
 * 装配。占点剪影按「tick:站点 id」缓存:同一处据点被反复夺走时,每次都取同一张已涂装图。
 */
export const fxPlanOf = (input: FxPlanInput): FxPlan => {
  const project = projectorOf(input.cellOf);
  const cues = cuesOf(input.ticks, project, input.colors);
  const states = statesOf(input.ticks, project, input.colors);
  const frames = planFx(input.frames, cues, states);
  const silhouetteOfCue = silhouetteCacheOf(input);

  return {
    frameOf: (index) => frames.get(index),
    cues,
    colors: input.colors,
    artOf: (cue) => silhouetteOfCue(cue)?.art,
  };
};

/** 流式装配的输入:选中 tick 序列 + 倍速,不吃帧数组(逐帧描述符按帧号现算)。 */
export type FxStreamPlanInput = {
  readonly picked: readonly ReplayTickLine[];
  readonly tickFrames: number;
  readonly hasResult: boolean;
  readonly ticks: readonly ReplayTickLine[];
  readonly map: MapDefinition;
  readonly pack: Pack;
  readonly colors: ReadonlyMap<number, string>;
  readonly cellOf: FxPlanInput["cellOf"];
};

/**
 * 流式装配:与 `fxPlanOf` **逐帧等价**(同一份 cue、同一套状态推进),但 `frameOf`
 * 是顺序游标——只持有存活窗口与当前 tick 状态,不预展开全片的 `FxFrame` 表。
 * 取用契约同 `fxStreamOf`:帧号非递减地问。
 */
export const fxStreamPlanOf = (input: FxStreamPlanInput): FxPlan => {
  const project = projectorOf(input.cellOf);
  const cues = cuesOf(input.ticks, project, input.colors);
  const hold = holdFramesOf(input.tickFrames);
  const firstFrame = new Map<number, number>();
  input.picked.forEach((tick, at) => {
    if (!firstFrame.has(tick.tick)) firstFrame.set(tick.tick, OPENING_FRAMES + at * hold);
  });
  const frameOf = fxStreamOf({
    cues,
    states: tickStateProviderOf(input.ticks, project, input.colors),
    frameAt: (index) => outputFrameAt(index, input.picked, input.tickFrames, input.hasResult),
    firstFrameOf: (tick) => firstFrame.get(tick),
  });
  const silhouetteOfCue = silhouetteCacheOf(input);
  return {
    frameOf,
    cues,
    colors: input.colors,
    artOf: (cue) => silhouetteOfCue(cue)?.art,
  };
};
