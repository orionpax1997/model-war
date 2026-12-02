/**
 * 对战板与开场:两侧展位(立绘 + 石板 + 数据牌)以及从亮相到开打的过渡。
 *
 * ── 两套坐标系,分得开才不出错 ──
 *
 * 战场与浅溪按**逻辑像素**(960×540)绘制,再 2× 最近邻放到成片,像素边缘因此永远对齐。
 * 展位与文字不走这一步:它们直接画在**成片坐标**(1920×1080)上。文字若也先画在逻辑画布
 * 再放大 2×,字号会变成两倍、笔画变糊;而石板、数据牌是烘焙好的成片尺寸素材,原样贴即可。
 *
 * ── 为什么展位住在这里,不住在 `battlefield.ts` ──
 *
 * 战场只画**回放事实**:格子、点位、单位。展位画的是选手身份(立绘、名字、三项计数)和
 * 转场动画,它们不属于战场数据。分开之后,战场可以在没有任何立绘的机器上照常出片。
 *
 * ── 立绘缺席时不阻塞渲染 ──
 *
 * 立绘把当**可选输入**:素材包里没有对应图时,展位照常出现在正确位置,只画一块阵营色印记。
 * 这样整条渲染链、帧表与验收都能先在可分发的素材上跑通,换图不需要改代码。
 */

import { readFileSync } from "node:fs";

import { createCanvas, Image, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import type { ReplayTickLine } from "@model-war/schema";

import { FRAME_H, FRAME_W } from "./battlefield.js";
import { type PackImage } from "./pixel-assets.js";
import type { SeatView } from "./replay-frame.js";
import { FONT_FAMILY } from "./watch-style.js";

/** 展位中心(成片坐标)。与原型一致:左列 x=87、右列 1833,上排 y=236、下排 858。 */
export type Booth = {
  readonly seat: number;
  readonly cx: number;
  readonly cy: number;
  readonly right: boolean;
};

const BOOTH_X = 87;
const BOOTH_Y_TOP = 236;
const BOOTH_Y_BOTTOM = 858;

export const boothsOf = (seats: readonly SeatView[]): readonly Booth[] =>
  seats.map((seat) => {
    const right = seat.seat === 1 || seat.seat === 2;
    const lower = seat.seat === 2 || seat.seat === 3;
    return {
      seat: seat.seat,
      cx: right ? FRAME_W - BOOTH_X : BOOTH_X,
      cy: lower ? BOOTH_Y_BOTTOM : BOOTH_Y_TOP,
      right,
    };
  });

/** 石台与数据牌的落位(成片坐标),来自原型 C2。 */
const PLATFORM = { width: 156, height: 64, dy: 32 } as const;
const BOARD = { width: 150, height: 102, dx: 75, dy: 42 } as const;
/** 数据牌内部:表头底边(分隔线)与牌面底边,相对牌顶。 */
const HEADER_BOTTOM = 36;
const FACE_BOTTOM = 92;

/** 字号(成片像素)。原型:名字 21 自适应缩小,标签 13,数字 23 等宽。 */
const NAME_SIZE = 21;
const LABEL_SIZE = 13;
const NUMBER_SIZE = 23;
const NOTE_SIZE = 32;

const font = (size: number, weight = "700"): string =>
  `${weight} ${String(size)}px "${FONT_FAMILY}"`;

const numberFont = (size: number): string =>
  `700 ${String(size)}px "DejaVu Sans Mono", "${FONT_FAMILY}", monospace`;

const roundRect = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void => {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + width - radius, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + radius);
  ctx.lineTo(x + width, y + height - radius);
  ctx.quadraticCurveTo(x + width, y + height, x + width - radius, y + height);
  ctx.lineTo(x + radius, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
};

/** 三项计数:单位 / 基地 / 资源点。全部由本帧 tick 算出,不读累计或排名。 */
export const countsOf = (
  tick: ReplayTickLine,
): ReadonlyMap<number, readonly [number, number, number]> => {
  const counts = new Map<number, [number, number, number]>();
  for (const player of tick.players) counts.set(player.index, [0, 0, 0]);
  for (const unit of tick.units) {
    const row = counts.get(unit.owner);
    if (row !== undefined) row[0] += 1;
  }
  for (const site of tick.sites) {
    const row = counts.get(site.owner);
    if (row === undefined) continue;
    if (site.kind === "base") row[1] += 1;
    else row[2] += 1;
  }
  return counts;
};

/** 立绘 + 像素脚锚。素材缺席时返回 undefined,由调用方画印记。 */
export type Portrait = {
  readonly image: PackImage;
  readonly large: PackImage | undefined;
  /** 立绘上的脚锚(缩略图上的像素坐标)。 */
  readonly anchor: { readonly x: number; readonly y: number };
  readonly displayName: string;
};

type StageFamily = {
  readonly aliases: readonly string[];
  readonly displayName: string;
  readonly file: string;
  readonly large: string;
  readonly anchor: readonly [number, number];
  readonly width: number;
  readonly height: number;
  readonly anchorOverride?: { readonly x?: number; readonly y?: number };
};

type StageManifest = {
  readonly families: Readonly<Record<string, StageFamily>>;
  readonly c2: {
    readonly platform: string;
    readonly board: string;
    readonly stand: readonly [number, number];
    readonly faceBottom: number;
    readonly ramp: readonly (readonly [number, number, number])[];
    readonly ink: readonly [number, number, number];
    readonly dim: readonly [number, number, number];
  };
};

/** 一份已装载的开场素材:按模型族索引的立绘 + C2 石构件 + 材质色阶。 */
export type StageAssets = {
  readonly manifest: StageManifest;
  readonly dir: string;
  readonly portraitOf: (family: string) => Portrait | undefined;
  readonly platform: PackImage;
  readonly board: PackImage;
};

const decode = (path: string): PackImage => {
  const img = new Image();
  img.src = readFileSync(path);
  return { image: img, width: img.width, height: img.height };
};

/** 装载 `stage.json` 与其中的图。它和 `pack.json` 同层。 */
export const loadStage = (dir: string): StageAssets => {
  const manifest = JSON.parse(readFileSync(`${dir}/stage.json`, "utf8")) as StageManifest;
  const cache = new Map<string, PackImage>();
  const imageOf = (relative: string): PackImage => {
    const cached = cache.get(relative);
    if (cached !== undefined) return cached;
    const decoded = decode(`${dir}/${relative}`);
    cache.set(relative, decoded);
    return decoded;
  };
  return {
    manifest,
    dir,
    platform: imageOf(manifest.c2.platform),
    board: imageOf(manifest.c2.board),
    portraitOf: (family) => {
      const entry = Object.values(manifest.families).find((candidate) =>
        candidate.aliases.includes(family),
      );
      if (entry === undefined) return undefined;
      const image = imageOf(entry.file);
      const large = imageOf(entry.large);
      const override = entry.anchorOverride ?? {};
      return {
        image,
        large,
        displayName: entry.displayName,
        anchor: {
          x: Math.round((override.x ?? entry.anchor[0] / entry.width) * image.width),
          y: Math.round((override.y ?? entry.anchor[1] / entry.height) * image.height),
        },
      };
    },
  };
};

/**
 * 数据牌上显示的名字 = 回放里的 `model`,也就是 `models.yaml` 的 `slug`。
 *
 * 为什么不显示素材包的展示名:slug 是本仓库唯一的模型标识(名册、档案目录、赛季配置都用它),
 * 观众看到 `hy4-flash` 才能和别处对上;展示名是另一套叫法,多一处真源就多一处会分叉。
 * 素材包里仍留着 `displayName`,但它不参与画面。
 */
export const labelOf = (seat: SeatView): string => seat.model;

/** 上半:左侧阵营色竖条 + 模型名。竖条固定 4×16、圆角 2,整行垂直居中。 */
const drawName = (
  ctx: SKRSContext2D,
  name: string,
  color: string,
  ink: string,
  header: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  },
): void => {
  const bar = 4;
  const gap = 8;
  const railHeight = 16;
  const available = header.right - header.left;

  let size = NAME_SIZE;
  ctx.font = font(size);
  while (ctx.measureText(name).width > available - bar - gap && size > 8) {
    size -= 1;
    ctx.font = font(size);
  }
  const metrics = ctx.measureText(name);
  const ascent = metrics.actualBoundingBoxAscent || size * 0.74;
  const descent = metrics.actualBoundingBoxDescent || size * 0.22;

  const railY = header.top + Math.floor((header.bottom - header.top - railHeight) / 2);
  ctx.fillStyle = color;
  roundRect(ctx, header.left, railY, bar, railHeight, 2);
  ctx.fill();

  const textY = header.top + (header.bottom - header.top - (ascent + descent)) / 2;
  ctx.fillStyle = ink;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(name, header.left + bar + gap, textY + ascent);
};

/** 下半:三项计数整块垂直居中;数字与标签以包围盒对齐。 */
const drawStats = (
  ctx: SKRSContext2D,
  cx: number,
  top: number,
  bottom: number,
  values: readonly [number, number, number],
  ink: string,
  dim: string,
): void => {
  const numbers = values.map((value) => String(value));
  const labels = ["单位", "基地", "资源点"] as const;

  ctx.font = numberFont(NUMBER_SIZE);
  const numberMetrics = numbers.map((text) => ctx.measureText(text));
  ctx.font = font(LABEL_SIZE);
  const labelMetrics = labels.map((text) => ctx.measureText(text));

  const numberAscent = Math.max(
    ...numberMetrics.map((m) => m.actualBoundingBoxAscent || NUMBER_SIZE * 0.72),
  );
  const numberDescent = Math.max(
    ...numberMetrics.map((m) => m.actualBoundingBoxDescent || NUMBER_SIZE * 0.2),
  );
  const labelAscent = Math.max(
    ...labelMetrics.map((m) => m.actualBoundingBoxAscent || LABEL_SIZE * 0.74),
  );
  const labelDescent = Math.max(
    ...labelMetrics.map((m) => m.actualBoundingBoxDescent || LABEL_SIZE * 0.2),
  );
  const gap = 5;
  const blockHeight = numberAscent + numberDescent + gap + labelAscent + labelDescent;
  const rowTop = top + Math.floor((bottom - top - blockHeight) / 2);

  numbers.forEach((number, index) => {
    const x = cx + 41 * (index - 1);
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.font = numberFont(NUMBER_SIZE);
    ctx.fillStyle = ink;
    ctx.fillText(number, x, rowTop + numberAscent);
    ctx.font = font(LABEL_SIZE);
    ctx.fillStyle = dim;
    ctx.fillText(labels[index] ?? "", x, rowTop + numberAscent + numberDescent + gap + labelAscent);
  });
  ctx.textAlign = "left";
};

const mixCss = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): string => {
  const mix = (x: number, y: number): number => Math.round(x + (y - x) * t);
  return `rgb(${String(mix(a[0], b[0]))},${String(mix(a[1], b[1]))},${String(mix(a[2], b[2]))})`;
};

type Palette = {
  readonly ramp: readonly (readonly [number, number, number])[];
  readonly ink: string;
  readonly dim: string;
};

const paletteOf = (stage: StageAssets | undefined): Palette => {
  const c2 = stage?.manifest.c2;
  const ramp = c2?.ramp ?? [
    [155, 174, 156],
    [105, 131, 111],
    [69, 97, 78],
    [196, 210, 178],
  ];
  return {
    ramp,
    ink: `rgb(${(c2?.ink ?? [34, 61, 47]).join(",")})`,
    dim: `rgb(${(c2?.dim ?? [56, 84, 63]).join(",")})`,
  };
};

/** 只画数据牌(不含石台与立绘)。开场与稳态共用。 */
const drawBoard = (
  ctx: SKRSContext2D,
  stage: StageAssets | undefined,
  seat: SeatView,
  booth: Booth,
  tick: ReplayTickLine,
): void => {
  const palette = paletteOf(stage);
  const cx = Math.round(booth.cx);
  const top = Math.round(booth.cy) + BOARD.dy;
  const left = cx - BOARD.dx;

  if (stage !== undefined) {
    ctx.drawImage(stage.board.image as unknown as Canvas, left, top);
  } else {
    ctx.fillStyle = mixCss(palette.ramp[1]!, palette.ramp[3]!, 0.4);
    roundRect(ctx, left, top, BOARD.width, BOARD.height, 4);
    ctx.fill();
  }

  const divider = top + HEADER_BOTTOM;
  drawName(ctx, labelOf(seat), seat.color, palette.ink, {
    left: left + 11,
    top: top + 2,
    right: left + BOARD.width - 11,
    bottom: divider,
  });
  ctx.fillStyle = mixCss(palette.ramp[0]!, palette.ramp[1]!, 0.69);
  ctx.fillRect(cx - 63, divider, 126, 1);
  drawStats(
    ctx,
    cx,
    divider + 1,
    top + FACE_BOTTOM,
    countsOf(tick).get(seat.seat) ?? [0, 0, 0],
    palette.ink,
    palette.dim,
  );
};

/** 画一座立绘缺席时的印记:一块阵营色身体 + 一个头,不画空框。 */
const drawStandIn = (
  ctx: SKRSContext2D,
  seat: SeatView,
  cx: number,
  footY: number,
  scale = 1,
): void => {
  const bodyHeight = Math.round(74 * scale);
  const bodyWidth = Math.round(44 * scale);
  ctx.fillStyle = `${seat.color}cc`;
  roundRect(
    ctx,
    cx - bodyWidth / 2,
    footY - bodyHeight,
    bodyWidth,
    bodyHeight,
    Math.round(14 * scale),
  );
  ctx.fill();
  ctx.fillStyle = "rgba(246,242,226,0.86)";
  const head = Math.round(11 * scale);
  roundRect(ctx, cx - head, footY - bodyHeight + Math.round(12 * scale), head * 2, head * 2, head);
  ctx.fill();
};

/** 立绘的脚落在石台顶面的 `stand` 点。 */
const portraitFoot = (booth: Booth, stage: StageAssets | undefined): readonly [number, number] => {
  const stand = stage?.manifest.c2.stand ?? [PLATFORM.width / 2, PLATFORM.height * 0.68];
  return [
    Math.round(booth.cx) - PLATFORM.width / 2 + stand[0]!,
    Math.round(booth.cy) - PLATFORM.dy + stand[1]!,
  ];
};

/**
 * 稳态展位:石板 + 立绘 + 数据牌。开屏终帧也走这里,保证两侧逐像素一致。
 */
export const drawSettled = (
  ctx: SKRSContext2D,
  stage: StageAssets | undefined,
  seat: SeatView,
  booth: Booth,
  tick: ReplayTickLine,
  portrait: Portrait | undefined,
): void => {
  const cx = Math.round(booth.cx);
  const top = Math.round(booth.cy) - PLATFORM.dy;
  const left = cx - PLATFORM.width / 2;

  if (stage !== undefined) {
    ctx.drawImage(stage.platform.image as unknown as Canvas, left, top);
  } else {
    const palette = paletteOf(stage);
    ctx.fillStyle = mixCss(palette.ramp[1]!, palette.ramp[2]!, 0.4);
    roundRect(ctx, left, top, PLATFORM.width, PLATFORM.height, 12);
    ctx.fill();
  }

  const [footX, footY] = portraitFoot(booth, stage);
  if (portrait !== undefined) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(
      portrait.image.image as unknown as Canvas,
      Math.round(footX - portrait.anchor.x),
      Math.round(footY - portrait.anchor.y),
    );
  } else {
    drawStandIn(ctx, seat, cx, footY);
  }

  drawBoard(ctx, stage, seat, booth, tick);
};

// ---------------------------------------------------------------------------
// 开场:四角亮相 → 归位。全部按成片坐标算,曲线与原型 A 一致。
// ---------------------------------------------------------------------------

/** 亮相脚点(成片坐标),取自原型 A。 */
const STARTS: readonly (readonly [number, number])[] = [
  [330, 432],
  [1590, 432],
  [1590, 967],
  [330, 967],
];

/** 亮相高度(成片像素):上排稍矮,与原型 372/385 一致。 */
const HERO_HEIGHT = [372, 372, 385, 385] as const;
/** 上抛弧高(成片像素)。 */
const ARC = 12;

export const OPENING_SEC = 5;
/** 亮相定格:0..0.6s。 */
export const OPENING_HOLD = 0.6;
/** 终帧起点:4.18s 起就是纯 C2 板。 */
export const OPENING_END = 4.18;

/** smoothstep:与原型 `ease(a,b,t)` 同一条曲线。 */
export const ease = (a: number, b: number, t: number): number => {
  const u = Math.max(0, Math.min(1, (t - a) / (b - a)));
  return u * u * (3 - 2 * u);
};

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

const resize = (image: PackImage, width: number, height: number): Canvas => {
  const out = createCanvas(Math.max(1, width), Math.max(1, height));
  const ctx = out.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(image.image as unknown as Canvas, 0, 0, out.width, out.height);
  return out;
};

const blend = (a: Canvas, b: Canvas, t: number): Canvas => {
  const out = createCanvas(a.width, a.height);
  const ctx = out.getContext("2d");
  ctx.drawImage(a, 0, 0);
  ctx.globalAlpha = t;
  ctx.drawImage(b, 0, 0);
  return out;
};

/** 亮相时挂在人物内侧的名字牌:阵营色小竖条 + 字 + 影。 */
const drawNameTag = (
  ctx: SKRSContext2D,
  name: string,
  color: string,
  x: number,
  y: number,
  alpha: number,
): void => {
  void NOTE_SIZE;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = font(32);
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = color;
  roundRect(ctx, x, y + 6, 6, 20, 2);
  ctx.fill();
  ctx.fillStyle = "rgba(21,30,36,0.86)";
  ctx.fillText(name, x + 18 + 1, y + 24 + 2);
  ctx.fillStyle = "rgb(244,247,222)";
  ctx.fillText(name, x + 18, y + 24);
  ctx.restore();
};

/**
 * 画开场的一帧。曲线与原型 A 完全一致:
 * `go = ease(1.07,3.65)`,`q = ease(0.95,3.65)`,`slabIn = ease(2.22,3.48)`。
 * 立绘始终用大图重采样,`q ≥ 0.84` 后交叉淡化到缩略图,末帧与稳态板一致。
 */
export const drawOpening = (
  ctx: SKRSContext2D,
  stage: StageAssets | undefined,
  seats: readonly SeatView[],
  tick: ReplayTickLine,
  portraits: ReadonlyMap<number, Portrait>,
  timeSec: number,
): void => {
  const booths = boothsOf(seats);
  if (timeSec >= OPENING_END) {
    for (const seat of seats) {
      const booth = booths.find((candidate) => candidate.seat === seat.seat);
      if (booth !== undefined) drawSettled(ctx, stage, seat, booth, tick, portraits.get(seat.seat));
    }
    return;
  }

  const go = ease(1.07, 3.65, timeSec);
  const q = ease(0.95, 3.65, timeSec);
  const slabIn = ease(2.22, 3.48, timeSec);
  const tagOff = ease(0.84, 1.4, timeSec);
  const plateIn = ease(0.66, 1, go);

  for (const seat of seats) {
    const booth = booths.find((candidate) => candidate.seat === seat.seat);
    if (booth === undefined) continue;
    const portrait = portraits.get(seat.seat);
    const start = STARTS[seat.seat] ?? [booth.cx, booth.cy];
    const [footX, footY] = portraitFoot(booth, stage);

    // 石台:就位途中才淡入。
    if (stage !== undefined && slabIn > 0) {
      ctx.save();
      ctx.globalAlpha = slabIn;
      ctx.drawImage(
        stage.platform.image as unknown as Canvas,
        Math.round(booth.cx) - PLATFORM.width / 2,
        Math.round(booth.cy) - PLATFORM.dy,
      );
      ctx.restore();
    }

    const x = Math.round(lerp(start[0]!, footX, go));
    const y = Math.round(lerp(start[1]!, footY, go) - ARC * Math.sin(Math.PI * go));

    if (portrait !== undefined) {
      const target = HERO_HEIGHT[seat.seat] ?? 372;
      const ratio = lerp(target / portrait.image.height, 1, q);
      const width = Math.round(portrait.image.width * ratio);
      const height = Math.round(portrait.image.height * ratio);
      let art = resize(portrait.large ?? portrait.image, width, height);
      if (portrait.large !== undefined && q >= 0.84) {
        const terminal = resize(portrait.image, width, height);
        art = q >= 1 ? terminal : blend(art, terminal, ease(0.84, 1, q));
      }
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(
        art,
        Math.round(x - portrait.anchor.x * ratio),
        Math.round(y - portrait.anchor.y * ratio),
      );
    } else {
      const scale = lerp((HERO_HEIGHT[seat.seat] ?? 372) / 190, 1, q);
      drawStandIn(ctx, seat, x, y, scale);
    }

    // 亮相名字牌:从亮相位置淡出。
    if (tagOff < 1) {
      const tag = labelOf(seat);
      ctx.font = font(32);
      const width = ctx.measureText(tag).width;
      const tagX = seat.seat === 0 || seat.seat === 3 ? start[0]! + 162 : start[0]! - 157 - width;
      drawNameTag(ctx, tag, seat.color, tagX, start[1]! - 172, 1 - tagOff);
    }

    // 数据牌:在最后 34% 位移里淡入。
    if (plateIn > 0) {
      ctx.save();
      ctx.globalAlpha = plateIn;
      drawBoard(ctx, stage, seat, booth, tick);
      ctx.restore();
    }
  }
};

/**
 * 开场暗罩:一张全强度图层,由调用方用 `globalAlpha` 调浓淡(强度 = 1 − 底色权重)。
 *
 * 与原型一致:底色 (28,43,42) 上叠四团阵营色高斯光斑,光斑中心在亮相点上方 174 处,
 * 权重峰值 0.19。整张图按 240×135 画再放大,得到柔和的过渡,而不是四块硬圆。
 */
export const openingVeil = (seats: readonly SeatView[]): Canvas => {
  const smallW = 240;
  const smallH = 135;
  const small = createCanvas(smallW, smallH);
  const sctx = small.getContext("2d");
  const shade: readonly [number, number, number] = [28, 43, 42];
  const image = sctx.createImageData(smallW, smallH);
  const colors = seats.map((seat) => {
    const hex = seat.color.replace("#", "");
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
    ] as const;
  });
  for (let y = 0; y < smallH; y += 1) {
    for (let x = 0; x < smallW; x += 1) {
      const xx = 8 * x + 4;
      const yy = 8 * y + 4;
      const at = (y * smallW + x) * 4;
      let r = shade[0];
      let g = shade[1];
      let b = shade[2];
      for (let seat = 0; seat < 4; seat += 1) {
        const start = STARTS[seat];
        const color = colors[seat];
        if (start === undefined || color === undefined) continue;
        const weight =
          Math.exp(-(((xx - start[0]!) / 365) ** 2 + ((yy - (start[1]! - 174)) / 300) ** 2)) * 0.19;
        r += (color[0] - shade[0]) * weight;
        g += (color[1] - shade[1]) * weight;
        b += (color[2] - shade[2]) * weight;
      }
      image.data[at] = Math.round(r);
      image.data[at + 1] = Math.round(g);
      image.data[at + 2] = Math.round(b);
      image.data[at + 3] = 255;
    }
  }
  sctx.putImageData(image, 0, 0);
  const canvas = createCanvas(FRAME_W, FRAME_H);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(small, 0, 0, FRAME_W, FRAME_H);
  return canvas;
};
