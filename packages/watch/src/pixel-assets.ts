/**
 * 素材包装载:一个目录 + 一份 `pack.json` → 「按角色取图」的一张表。
 *
 * ── 为什么不把图写进代码 ──
 *
 * 观战画面的一切外观都要能被**换一套图**替换,而绘图代码不动。所以外观只有两种来源:
 * 素材包里的 PNG(据点/单位/植被/墙)与纯几何(地面纹理、格子、面板)。这里负责前者,
 * 绘图只认「角色名」(`wall`、`outpost`、`worker`),不认文件名。
 *
 * ── 替色只按阵营色,不按座位号 ──
 *
 * 素材自带的默认涂装是美术自选色。渲染时把「可涂装像素」整体压到本局座位色上,同一张图
 * 服务四个座位,不需要每个座位一套素材。中立(无主)压成灰——中立资源点和有主资源点必须
 * 一眼分开。可涂装的判据写在 `pack.json`(`tint`),不写在绘图代码里:换一套配色不同的
 * 素材时,判据跟着素材走。
 *
 * ── 打包后的 CLI 怎么找到这些图 ──
 *
 * 单文件 CLI 跑在别的目录,`import.meta.url` 指不到源码树。所以先试源码/`dist` 旁边的
 * `../assets/<pack>`,再退回 `require.resolve("@model-war/watch/assets/...")`——后者靠
 * `package.json` 的 `exports` 子路径。两条都失败就抛错:没有素材就画不出场景,硬画会让人
 * 以为「这局的地形长这样」。
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { createCanvas, Image, type Canvas } from "@napi-rs/canvas";

/** 素材包默认落点(相对本文件)。换包 = 换这一层目录里的内容 + 这份 JSON。 */
const PACK_DIR = "../assets/pixel-theme-01";

/** 素材包读不出来。调用方据此拒跑(退出码 1),不降级。 */
export class PackLookupError extends Error {}

/** 可涂装像素的判据:色相区间 + 最低饱和度。`role` 决定用哪一组。 */
export type TintRule = {
  readonly hueMin: number;
  readonly hueMax: number;
  readonly minSaturation: number;
};

/** 包描述文件(`pack.json`)的形状。素材角色名 → 文件名;判据与配色也在这里。 */
export type PackManifest = {
  readonly name: string;
  readonly attribution: string;
  /** 角色名 → 包内相对路径。缺角色就退化成纯色块,不阻止渲染。 */
  readonly art: Readonly<Record<string, string>>;
  /** 默认涂装规则(单位/据点共用)。 */
  readonly tint: TintRule;
  /** 资源点的涂装规则(通常是暖色箱子)。缺省时用 `tint`。 */
  readonly resourceTint?: TintRule;
  /** 地面/植被等地貌的固定底色,用于把地形调子与素材对齐。 */
  readonly terrain?: {
    readonly grass: readonly [number, number, number];
    readonly road: readonly [number, number, number];
    readonly roadEdge: readonly [number, number, number];
  };
};

/** 一张已解码的素材。 */
export type PackImage = {
  readonly image: Image;
  readonly width: number;
  readonly height: number;
};

/** 一个装载好的素材包。`art(role)` 缺席时返回 undefined。 */
export type Pack = {
  readonly dir: string;
  readonly manifest: PackManifest;
  readonly art: (role: string) => PackImage | undefined;
};

const packDirOf = (): string => {
  const local = new URL(PACK_DIR, import.meta.url);
  if (existsSync(local)) {
    return local.pathname;
  }
  try {
    const resolved = createRequire(import.meta.url).resolve(
      "@model-war/watch/assets/pixel-theme-01/pack.json",
    );
    return resolved.replace(/\/pack\.json$/, "");
  } catch (cause) {
    throw new PackLookupError(
      `找不到观战素材包:${PACK_DIR} 与 @model-war/watch/assets 都不存在` +
        `(${cause instanceof Error ? cause.message : String(cause)})`,
    );
  }
};

const decode = (path: string): PackImage => {
  const image = new Image();
  image.src = readFileSync(path);
  return { image, width: image.width, height: image.height };
};

/** 读包描述。形状不对就抛错——「读得到但缺字段」是一种更隐蔽的缺素材。 */
export const readPackManifest = (dir: string): PackManifest => {
  const path = `${dir}/pack.json`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    throw new PackLookupError(
      `读不到素材包描述 ${path}:${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const manifest = parsed as Partial<PackManifest>;
  if (typeof manifest.name !== "string" || typeof manifest.art !== "object") {
    throw new PackLookupError(`${path} 缺 name 或 art`);
  }
  const tint = manifest.tint;
  if (
    tint === undefined ||
    typeof tint.hueMin !== "number" ||
    typeof tint.hueMax !== "number" ||
    typeof tint.minSaturation !== "number"
  ) {
    throw new PackLookupError(`${path} 的 tint 不完整(要 hueMin/hueMax/minSaturation)`);
  }
  return {
    name: manifest.name,
    attribution: manifest.attribution ?? "",
    art: manifest.art ?? {},
    tint,
    ...(manifest.resourceTint === undefined ? {} : { resourceTint: manifest.resourceTint }),
    ...(manifest.terrain === undefined ? {} : { terrain: manifest.terrain }),
  };
};

/** 装载素材包。每局读一次,不是每帧。 */
export const loadPack = (dir = packDirOf()): Pack => {
  const manifest = readPackManifest(dir);
  const cache = new Map<string, PackImage | undefined>();
  return {
    dir,
    manifest,
    art: (role) => {
      if (cache.has(role)) return cache.get(role);
      const file = manifest.art[role];
      const path = file === undefined ? undefined : `${dir}/${file}`;
      const image = path !== undefined && existsSync(path) ? decode(path) : undefined;
      cache.set(role, image);
      return image;
    },
  };
};

/** RGB → HSV 的色相与饱和度(0..1)。涂装判据只用这两项。 */
const hueSatOf = (r: number, g: number, b: number): readonly [number, number] => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const span = max - min;
  const saturation = max === 0 ? 0 : span / max;
  if (span === 0) return [0, saturation];
  const hue =
    max === r
      ? (((g - b) / span) % 6) / 6
      : max === g
        ? ((b - r) / span + 2) / 6
        : ((r - g) / span + 4) / 6;
  return [hue < 0 ? hue + 1 : hue, saturation];
};

/** 一条像素是不是「可涂装」。判据来自素材包,不来自绘图代码。 */
const paint32 = (r: number, g: number, b: number, rule: TintRule): boolean => {
  const [hue, saturation] = hueSatOf(r, g, b);
  if (saturation < rule.minSaturation) return false;
  return hue >= rule.hueMin && hue <= rule.hueMax;
};

const hexToRgb = (color: string): readonly [number, number, number] => {
  const at = color.startsWith("#") ? 1 : 0;
  return [
    Number.parseInt(color.slice(at, at + 2), 16),
    Number.parseInt(color.slice(at + 2, at + 4), 16),
    Number.parseInt(color.slice(at + 4, at + 6), 16),
  ];
};

/** 中立单位的灰。比任何座位色都低饱和,一眼能看出「没有主人」。 */
const NEUTRAL_TINT = "#8d9aa2";

/** 涂装参考亮度:素材自带的明暗按 `亮度 / 0.88` 放大到阵营色上。 */
const LIVERY_REFERENCE = 0.88;

/** 中立灰的亮度系数:纯灰沿素材自身的 v 缩放,不乘任何色相。 */
const NEUTRAL_SCALE = 142;

/**
 * 把素材涂成本局阵营色,并按目标尺寸缩放。同一 (角色, 颜色, 尺寸) 只算一次。
 *
 * 涂装沿用素材自己的明暗(`ramp = 亮度 / 参考亮度`),所以屋顶、车身、头盔、箱子的高光
 * 关系都还在,只是色相换成了座位色。整块平涂会把素材压成剪影,那就看不出是同一套画风了。
 */
const CACHE = new Map<string, Canvas>();

/** 等比缩放的目标尺寸:只有 `wall` 允许拉伸,其余一律保住素材自己的比例。 */
export type PaintOptions = {
  readonly color?: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly flip?: boolean;
  readonly rotate?: boolean;
};

export const paintArt = (pack: Pack, role: string, options: PaintOptions): Canvas | undefined => {
  const art = pack.art(role);
  if (art === undefined) {
    return undefined;
  }
  const tint =
    role === "resource" ? (pack.manifest.resourceTint ?? pack.manifest.tint) : pack.manifest.tint;
  const color = options.color ?? NEUTRAL_TINT;
  const key = [
    pack.dir,
    role,
    color,
    options.width,
    options.height,
    options.flip === true ? "f" : "",
    options.rotate === true ? "r" : "",
  ].join("|");
  const cached = CACHE.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const source = createCanvas(art.width, art.height);
  const sourceCtx = source.getContext("2d");
  sourceCtx.imageSmoothingEnabled = false;
  sourceCtx.drawImage(art.image, 0, 0);
  const data = sourceCtx.getImageData(0, 0, art.width, art.height);
  const target = hexToRgb(color);
  const neutral = options.color === undefined;
  for (let at = 0; at < data.data.length; at += 4) {
    const alpha = data.data[at + 3] ?? 0;
    if (alpha === 0) continue;
    const r = data.data[at] ?? 0;
    const g = data.data[at + 1] ?? 0;
    const b = data.data[at + 2] ?? 0;
    if (!paint32(r, g, b, tint)) continue;
    const value = Math.max(r, g, b) / 255;
    if (neutral) {
      const grey = Math.round(value * NEUTRAL_SCALE);
      data.data[at] = grey;
      data.data[at + 1] = grey;
      data.data[at + 2] = grey;
      continue;
    }
    const ramp = value / LIVERY_REFERENCE;
    data.data[at] = Math.min(255, Math.round(target[0] * ramp));
    data.data[at + 1] = Math.min(255, Math.round(target[1] * ramp));
    data.data[at + 2] = Math.min(255, Math.round(target[2] * ramp));
  }
  sourceCtx.putImageData(data, 0, 0);

  // 除墙之外一律等比:非等比缩放会把一套 32 位像素画压变形,而变形比尺寸更重要。
  const fit =
    role === "wall" ? 1 : Math.min(options.width / art.width, options.height / art.height);
  const width = Math.max(1, Math.round(role === "wall" ? options.width : art.width * fit));
  const height = Math.max(1, Math.round(role === "wall" ? options.height : art.height * fit));

  // 旋转后的画布**互换宽高**:先缩放到 width×height,再转 90° 得到 height×width。
  // 不互换就会在同尺寸画布里转,超出的一半被裁掉——竖墙片因此整段消失。
  const rotated = options.rotate === true;
  const flipped = options.flip === true;
  const out = createCanvas(rotated ? height : width, rotated ? width : height);
  const ctx = out.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  if (rotated) {
    ctx.translate(out.width, 0);
    ctx.rotate(Math.PI / 2);
  } else {
    ctx.translate(flipped ? out.width : 0, 0);
    ctx.scale(flipped ? -1 : 1, 1);
  }
  ctx.drawImage(source, 0, 0, width, height);
  CACHE.set(key, out);
  return out;
};

/**
 * 立绘的落脚点估计:**只用剪影本身**,不读角色名、不查坐标表。
 *
 * 判据是「最低的稳定接触带」。逐行数不透明像素;宽到够一条脚/裙摆的算稳定行,
 * 只有一两个像素的算噪点或道具尖角,不参与。最低那条稳定行的 y 就是地面线。
 *
 * 横向取身体重心(20%–60% 高度每行中点坐标的中位数),而不是整张图的中心:
 * 披风、尾巴、轮椅这类偏在一侧的道具会把包围盒拉偏,而身体不会。
 *
 * 这个估计对绝大多数站姿都够用。剪影本身把语义落脚点藏起来时(例如裙摆比脚更靠前),
 * 修正在素材自己的元数据里给(`portraits/<key>.json` 的 `anchor`),不改算法。
 */
export const contactAnchor = (
  alphaAt: (x: number, y: number) => number,
  width: number,
  height: number,
): { readonly x: number; readonly y: number } => {
  const minSpan = Math.max(2, Math.round(width * 0.02));
  const rows: number[][] = [];
  for (let y = 0; y < height; y += 1) {
    const xs: number[] = [];
    for (let x = 0; x < width; x += 1) {
      if (alphaAt(x, y) >= 220) xs.push(x);
    }
    rows.push(xs);
  }
  const nonEmpty = rows.flatMap((row, y) => (row.length > 0 ? [y] : []));
  if (nonEmpty.length === 0) return { x: width / 2, y: height };
  const stable: number[] = [];
  for (let y = 1; y < height; y += 1) {
    if ((rows[y]?.length ?? 0) >= minSpan && (rows[y - 1]?.length ?? 0) >= minSpan) stable.push(y);
  }
  const foot = (stable.length > 0 ? stable : nonEmpty).at(-1) ?? height - 1;
  const middles: number[] = [];
  for (let y = Math.round(height * 0.2); y < Math.round(height * 0.6); y += 1) {
    const row = rows[y];
    if (row !== undefined && row.length >= minSpan) {
      middles.push(row[Math.floor(row.length / 2)] ?? width / 2);
    }
  }
  const centre =
    middles.length > 0 ? (middles[Math.floor(middles.length / 2)] ?? width / 2) : width / 2;
  return { x: centre, y: foot };
};
