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
 * 战场只画**回放事实**:格子、点位、单位。展位画的是选手身份(立绘、名字、三项数据)和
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
import { familyOf, type SeatView } from "./replay-frame.js";
import type { TimelineFrame } from "./timeline.js";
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

/** 石台与数据牌的落位(成片坐标),来自原型 C2。牌高 136:下半要放两行(计数行+战绩行),
 * 加高只能往下长——牌顶离石台底只有 10px,往上长会撞石台。 */
const PLATFORM = { width: 156, height: 64, dy: 32 } as const;
const BOARD = { width: 150, height: 136, dx: 75, dy: 42 } as const;
/** 数据牌内部:表头底边(分隔线)与牌面底边,相对牌顶。 */
const HEADER_BOTTOM = 36;
const FACE_BOTTOM = 126;

/** 字号(成片像素)。原型:名字 21 自适应缩小,标签 13,数字 23 等宽,出局文案 27。 */
const NAME_SIZE = 21;
const LABEL_SIZE = 13;
const NUMBER_SIZE = 23;
/** 战绩行(下行)的 `K/D` 字号:独占一行,比上行计数略大一号——它是全牌最有戏的数字。 */
const RECORD_SIZE = 25;
const NOTE_SIZE = 32;
const CALL_SIZE = 27;

/**
 * 出局转场:5 帧淡入。
 *
 * 第 `age` 帧的不透明度是 `(age + 1) / 5`,于是 `age = 4` 起就是全量,不会留下半透明的稳态。
 * 换成突然切换的话,四座展位里的任何一座会在两帧之间整体换人,读起来像卡了一帧。
 */
export const ELIMINATION_FADE = 5;

const font = (size: number, weight = "700"): string =>
  `${weight} ${String(size)}px "${FONT_FAMILY}"`;

const numberFont = (size: number): string =>
  `700 ${String(size)}px "DejaVu Sans Mono", "${FONT_FAMILY}", monospace`;

/**
 * 一个座位此刻是不是出局了。**判据只有这一条**:`tick.players[seat].alive === false`。
 *
 * 不数事件:淘汰确实由 `player-eliminated` 标出,但那条事件与这条状态是同一天的两种记法,
 * 数它等于给同一件事建第二份判据。更要紧的是数不对:`economy-dead` 里资源归零、单位也可能
 * 为 0,而那只是经济耗尽、席位尚存(`alive` 不变);拿单位数或资源数推断出局会把它当成淘汰。
 */
export const eliminatedOf = (tick: ReplayTickLine, seat: number): boolean =>
  tick.players.find((player) => player.index === seat)?.alive === false;

/**
 * 数据牌下半画什么。`undefined` = 兵力/基地/资源点+战绩数字(在场时唯一画法),
 * 返回文案 = 整块换成居中一行。文案是判据,不随素材缺席变化。
 */
export const boardCallOf = (eliminated: boolean): string | undefined =>
  eliminated ? "出局" : undefined;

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

/**
 * 战绩计划:装配期对整局回放预计算的累计击杀/阵亡,按 tick 号查表(见 `combatPlanOf`)。
 * `[击杀, 阵亡]`,座位级口径,全部单位(含工人)对称计入。
 */
export type CombatPlan = {
  readonly recordOf: (tick: number, seat: number) => readonly [number, number];
};

/**
 * 数据牌四项:**兵力 / 基地 / 资源点**(上行三列,本帧计数)**+ 战绩**(下行 `K/D`)。
 *
 * - **兵力**就是本帧单位数(数什么就写什么,不按造价加权——加权和就是自创的战力公式了)。
 * - **基地/资源点**是本帧自方点位计数,分开报:基地是并行产线数(也是淘汰判据的一半),
 *   资源点是采集源归属数(采空点仍是自方的点,照计)——两件事的形状不同,不合并。
 * - **战绩**=`K/D`(累计击杀/阵亡),读装配期预计算的 `combatPlan`(本帧 tick 里没有这份事实,
 *   它是扫完整局才数出来的)。计划缺席(单帧调用)时退化成 `0/0`。
 */
export const boardStatsOf = (
  tick: ReplayTickLine,
  combat?: CombatPlan,
): ReadonlyMap<number, readonly [number, number, number, string]> => {
  const stats = new Map<number, [number, number, number, string]>();
  for (const player of tick.players) {
    const [kills, deaths] = combat?.recordOf(tick.tick, player.index) ?? [0, 0];
    stats.set(player.index, [0, 0, 0, `${String(kills)}/${String(deaths)}`]);
  }
  for (const unit of tick.units) {
    const row = stats.get(unit.owner);
    if (row !== undefined) row[0] += 1;
  }
  for (const site of tick.sites) {
    const row = stats.get(site.owner);
    if (row === undefined) continue;
    if (site.kind === "base") row[1] += 1;
    else row[2] += 1;
  }
  return stats;
};

/**
 * 累计战绩计划:扫一遍整局 ticks,逐 tick 结算死亡、按 tick 号存累计快照。
 *
 * 为什么必须在装配期算、不能在绘图时数帧:同一 tick 会被重复画 6 帧(`--speed`)、skip 模式
 * 会丢 tick、开场反复复用 tick 0——绘图层数事件必被放大或漏计。按 tick 号查表则同 tick 的
 * 所有帧读到同一份累计值,重复与丢弃都不影响计数(先例同 `eliminationPlanOf`/`fxPlanOf`)。
 *
 * - **D(阵亡)**数自方 `unit-destroyed` 事件:subjectId 是单位 id、id 终身唯一不复用,
 *   取上一 tick 同 id 的行定归属。纯事实,零推断。
 * - **K(击杀)**是座位级演绎,不是猜测:引擎是「移动步→战斗步」且一个单位一 tick 只留一条
 *   意图,所以真凶手在上一 tick 已存活、位置没动(本 tick 战死者同理)、且与受害者上一 tick
 *   的距离 ≤ 射程+受害者速度(受害者可能先走后死)。候选座位集合只含一个时它是必然凶手;
 *   多座位时留空不计,绝不挑一个。单位级归因(具体哪只单位)回放里不可知,也不做。
 *   worker 的 damage 为 0,不可能是凶手,直接排除。
 * - 基地不可摧毁、易主走占领步,不计击杀。A(助攻)不做:FFA 里基本是两座位成对交战,
 *   助攻数会恒为 0,报出来只会误导。
 */
export const combatPlanOf = (input: {
  readonly ticks: readonly ReplayTickLine[];
  readonly rangeOf: (type: string) => number;
  readonly speedOf: (type: string) => number;
  readonly damageOf: (type: string) => number;
}): CombatPlan => {
  const cumulative = new Map<number, [number, number]>();
  const rowOf = (seat: number): [number, number] => {
    const row = cumulative.get(seat);
    if (row !== undefined) return row;
    const created: [number, number] = [0, 0];
    cumulative.set(seat, created);
    return created;
  };
  const snapshots = new Map<number, ReadonlyMap<number, readonly [number, number]>>();
  let previous: ReplayTickLine | undefined;
  for (const tick of input.ticks) {
    if (previous !== undefined) {
      const previousById = new Map(previous.units.map((unit) => [unit.id, unit]));
      const currentById = new Map(tick.units.map((unit) => [unit.id, unit]));
      for (const event of tick.events) {
        if (event.kind !== "unit-destroyed") continue;
        const victim = previousById.get(event.subjectId);
        if (victim === undefined) continue;
        rowOf(victim.owner)[1] += 1;
        const reach = (type: string): number => input.rangeOf(type) + input.speedOf(victim.type);
        const candidateSeats = new Set<number>();
        for (const attacker of previous.units) {
          if (attacker.owner === victim.owner) continue;
          if (input.damageOf(attacker.type) <= 0) continue;
          const distance = Math.max(
            Math.abs(attacker.x - victim.x),
            Math.abs(attacker.y - victim.y),
          );
          if (distance > reach(attacker.type)) continue;
          // 本 tick 还活着且挪了位置的单位执行的是移动意图,不是攻击,剔除;
          // 本 tick 战死者不在当前行里,但它的攻击在死亡前已经结算,留在候选里。
          const now = currentById.get(attacker.id);
          if (now !== undefined && (now.x !== attacker.x || now.y !== attacker.y)) continue;
          candidateSeats.add(attacker.owner);
        }
        if (candidateSeats.size === 1) {
          rowOf([...candidateSeats][0]!)[0] += 1;
        }
      }
    }
    snapshots.set(
      tick.tick,
      new Map([...cumulative].map(([seat, row]) => [seat, [...row] as const])),
    );
    previous = tick;
  }
  return {
    recordOf: (tick, seat) => snapshots.get(tick)?.get(seat) ?? [0, 0],
  };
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
  /** 附加姿态(`victory` / `eliminated`):各自一套图与自己的缩略图脚锚。 */
  readonly poses?: Readonly<Record<string, StagePoseArt>>;
};

/** 一种姿态的图与它的缩略图几何:脚锚是**这张缩略图**上的像素,与本族在场态无关。 */
type StagePoseArt = {
  readonly file: string;
  readonly large: string;
  readonly anchor: readonly [number, number];
  readonly width: number;
  readonly height: number;
};

/** 结算画面要的两种姿态。在场态不在此列:它由 `portraitOf` 解析。 */
export type StagePose = "victory" | "eliminated";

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
  /**
   * 附加姿态的解析。与 `portraitOf` **分开**两处:在场态的脚锚被演算成像素,一处改动会让
   * 四个展位集体偏位;姿态图自带自己的缩略图几何,不走 `anchorOverride`。
   */
  readonly poseOf: (family: string, pose: StagePose) => Portrait | undefined;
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
  const familyOfAsset = (family: string): StageFamily | undefined =>
    Object.values(manifest.families).find((candidate) => candidate.aliases.includes(family));
  return {
    manifest,
    dir,
    platform: imageOf(manifest.c2.platform),
    board: imageOf(manifest.c2.board),
    poseOf: (family, pose) => {
      const entry = familyOfAsset(family);
      const art = entry?.poses?.[pose];
      if (entry === undefined || art === undefined) return undefined;
      const image = imageOf(art.file);
      return {
        image,
        large: imageOf(art.large),
        displayName: entry.displayName,
        anchor: {
          x: Math.round((art.anchor[0] / art.width) * image.width),
          y: Math.round((art.anchor[1] / art.height) * image.height),
        },
      };
    },
    portraitOf: (family) => {
      const entry = familyOfAsset(family);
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
 * 数据牌上显示的名字 = 回放里的 `model`,也就是 `models.yaml` 的 `slug`,**减去渠道档位后缀**。
 *
 * 为什么不显示素材包的展示名:slug 是本仓库唯一的模型标识(名册、档案目录、赛季配置都用它),
 * 观众看到 `hy4-flash` 才能和别处对上;展示名是另一套叫法,多一处真源就多一处会分叉。
 * 素材包里仍留着 `displayName`,但它不参与画面。
 *
 * 为什么剪掉 `-free`:它是渠道的计费档标记(`meta/muse-ember-1.1:free`),不是模型名的一部分,
 * 印在展位牌上只会把「叫什么」和「怎么计费」搐到一起。**只动显示层**:
 * `SeatView.model` 保持原样,因为族解析(立绘索引)与帧表里的 `model` 要的是档案身份。
 */
const TIER_SUFFIX = /-free$/;

export const labelOf = (seat: SeatView): string => seat.model.replace(TIER_SUFFIX, "");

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

/**
 * 下半两行:上行三列等宽计数(兵力/基地/资源点,数字在上、标签在下),下行战绩 `K/D`
 * 独占一行(小标签「战绩」+ 大数字整组居中)。两行拆开是因为三列同排时 `K/D` 五字符串
 * 必然溢出邻列、把全牌字号拖到 12px 在手机上看不清;牌面加高后它独占整宽,25px 都装得下。
 */
const drawStats = (
  ctx: SKRSContext2D,
  cx: number,
  top: number,
  bottom: number,
  values: readonly [number, number, number, string],
  ink: string,
  dim: string,
): void => {
  const counts = values.slice(0, 3).map((value) => String(value));
  const record = values[3];
  const countLabels = ["兵力", "基地", "资源点"] as const;
  const recordLabel = "战绩";
  // 上行列心等距 ±41/0,每列占宽 41(最右列的标签「资源点」39px 宽,正好贴着这条界,不再放宽)。
  const centers = [-41, 0, 41] as const;

  // 每列按自己占宽独立缩字:兵力三位数时只缩兵力那列,不连坐另两列。
  const fitSize = (text: string, maxWidth: number, start: number): number => {
    let size = start;
    ctx.font = numberFont(size);
    while (ctx.measureText(text).width > maxWidth && size > 12) {
      size -= 1;
      ctx.font = numberFont(size);
    }
    return size;
  };
  const countSizes = counts.map((text) => fitSize(text, 39, NUMBER_SIZE));
  const countMetrics = counts.map((text, index) => {
    ctx.font = numberFont(countSizes[index] ?? NUMBER_SIZE);
    return ctx.measureText(text);
  });
  ctx.font = font(LABEL_SIZE);
  const labelWidth = ctx.measureText(recordLabel).width;
  const labelMetrics = countLabels.map((text) => ctx.measureText(text));

  // 下行:「战绩」小标签 + `K/D` 大数字整组居中;组宽超过分隔线内宽(124)时只缩数字。
  const recordGap = 8;
  const recordSize = ((): number => {
    let size = RECORD_SIZE;
    ctx.font = numberFont(size);
    while (labelWidth + recordGap + ctx.measureText(record).width > 124 && size > 12) {
      size -= 1;
      ctx.font = numberFont(size);
    }
    return size;
  })();
  ctx.font = numberFont(recordSize);
  const recordMetrics = ctx.measureText(record);
  const recordWidth = recordMetrics.width;

  const maxAscent = (
    metrics: readonly { readonly actualBoundingBoxAscent?: number }[],
    sizes: readonly number[],
    fallback: number,
  ): number =>
    Math.max(...metrics.map((m, i) => m.actualBoundingBoxAscent || (sizes[i] ?? fallback) * 0.72));
  const maxDescent = (
    metrics: readonly { readonly actualBoundingBoxDescent?: number }[],
    sizes: readonly number[],
    fallback: number,
  ): number =>
    Math.max(...metrics.map((m, i) => m.actualBoundingBoxDescent || (sizes[i] ?? fallback) * 0.2));

  const countAscent = maxAscent(countMetrics, countSizes, NUMBER_SIZE);
  const countDescent = maxDescent(countMetrics, countSizes, NUMBER_SIZE);
  const labelAscent = Math.max(
    ...labelMetrics.map((m) => m.actualBoundingBoxAscent || LABEL_SIZE * 0.74),
  );
  const labelDescent = Math.max(
    ...labelMetrics.map((m) => m.actualBoundingBoxDescent || LABEL_SIZE * 0.2),
  );
  const recordAscent = Math.max(
    recordMetrics.actualBoundingBoxAscent || recordSize * 0.72,
    labelAscent,
  );
  const recordDescent = Math.max(
    recordMetrics.actualBoundingBoxDescent || recordSize * 0.2,
    labelDescent,
  );

  const gapCounts = 5;
  const rowGap = 10;
  const countsBlock = countAscent + countDescent + gapCounts + labelAscent + labelDescent;
  const recordBlock = recordAscent + recordDescent;
  const blockHeight = countsBlock + rowGap + recordBlock;
  const rowTop = top + Math.floor((bottom - top - blockHeight) / 2);

  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  counts.forEach((count, index) => {
    const x = cx + (centers[index] ?? 0);
    ctx.font = numberFont(countSizes[index] ?? NUMBER_SIZE);
    ctx.fillStyle = ink;
    ctx.fillText(count, x, rowTop + countAscent);
    ctx.font = font(LABEL_SIZE);
    ctx.fillStyle = dim;
    ctx.fillText(
      countLabels[index] ?? "",
      x,
      rowTop + countAscent + countDescent + gapCounts + labelAscent,
    );
  });

  const recordBaseline = rowTop + countsBlock + rowGap + recordAscent;
  const recordTotal = labelWidth + recordGap + recordWidth;
  ctx.font = font(LABEL_SIZE);
  ctx.fillStyle = dim;
  ctx.fillText(recordLabel, cx - recordTotal / 2 + labelWidth / 2, recordBaseline);
  ctx.font = numberFont(recordSize);
  ctx.fillStyle = ink;
  ctx.fillText(record, cx + recordTotal / 2 - recordWidth / 2, recordBaseline);
  ctx.textAlign = "left";
};

/**
 * 下半的出局文案:一行居中。与 `drawStats` 同一个纵向重心,只是整块换一句话。
 *
 * 抽成函数而不是把字塞进 `drawStats` 的某个分支:两件事的形状不同(一份是三列对齐的包围盒,
 * 一份是一行居中),共用一个函数会让两边互相迁就。
 */
const drawCall = (
  ctx: SKRSContext2D,
  cx: number,
  top: number,
  bottom: number,
  text: string,
  ink: string,
): void => {
  ctx.font = font(CALL_SIZE);
  const metrics = ctx.measureText(text);
  const ascent = metrics.actualBoundingBoxAscent || CALL_SIZE * 0.74;
  const descent = metrics.actualBoundingBoxDescent || CALL_SIZE * 0.22;
  const y = top + Math.floor((bottom - top - (ascent + descent)) / 2) + ascent;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = ink;
  ctx.fillText(text, cx, y);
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
  call: string | undefined,
  combat?: CombatPlan,
): void => {
  const palette = paletteOf(stage);
  const cx = Math.round(booth.cx);
  const top = Math.round(booth.cy) + BOARD.dy;
  const left = cx - BOARD.dx;

  if (stage !== undefined) {
    // 牌高已高于底图素材(150×102)的自然高:纵向拉伸到牌高,木纹拉长而不是露底。
    ctx.drawImage(stage.board.image as unknown as Canvas, left, top, BOARD.width, BOARD.height);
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
  if (call === undefined) {
    drawStats(
      ctx,
      cx,
      divider + 1,
      top + FACE_BOTTOM,
      boardStatsOf(tick, combat).get(seat.seat) ?? [0, 0, 0, "0/0"],
      palette.ink,
      palette.dim,
    );
  } else {
    drawCall(ctx, cx, divider + 1, top + FACE_BOTTOM, call, palette.ink);
  }
};

/** 画一座立绘缺席时的印记:一块阵营色身体 + 一个头,不画空框。 */
export const drawStandIn = (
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
 * 该族的出局姿态。素材缺席(族里没有 `poses.eliminated`)时返回 `undefined`,由调用方退回在场态。
 *
 * **不拿在场态的图改用它的锚**:两套锚点已经分别炸好(在场态的锚被演算成像素、姿态图自带
 * 自己的缩略图几何),混用会让立绘偏半个身位,而那是不会报错的。
 */
export const eliminatedArtOf = (
  stage: StageAssets | undefined,
  seat: SeatView,
): Portrait | undefined => stage?.poseOf(familyOf(seat.model), "eliminated");

/** 一座展位此刻的状态:在场,或出局(带 5 帧淡入的进度)。 */
export type SettledState = {
  readonly eliminated: boolean;
  /** 出局变体的不透明度:出局第 `age` 帧是 `(age+1)/5`,1 起全量。在场态恒为 1。 */
  readonly fade: number;
};

/** 在场态。开场终帧与未出局的座位都传它。 */
export const STANDING: SettledState = { eliminated: false, fade: 1 };

/**
 * 一个座位这一刻的展位状态。判据只取 `alive`(`eliminatedOf`),`age` 只影响淡入进度。
 *
 * 单独抽出来:它是「判据 + 转场进度」合成一件事的那一处,而两件都能单独断言——
 * `alive === false` 必须是出局,`economy-dead` 不得被当成出局。
 */
export const settledStateOf = (tick: ReplayTickLine, seat: number, age: number): SettledState =>
  eliminatedOf(tick, seat)
    ? { eliminated: true, fade: Math.min(1, (Math.max(0, age) + 1) / ELIMINATION_FADE) }
    : STANDING;

/**
 * 出局时间表:每个座位「已经出局了多少帧」。
 *
 * 淡入的分母是**帧**而不是 tick:一 tick 占 `--speed` 帧,按 tick 计数会让 5 帧淡入在不同
 * 倍速下变成不同的长度。起点取该座位出局的**首个渲染帧**(与原型一样在同一 tick 内往前走到首帧),
 * 于是 `age = 0` 的那一帧就是出局那一刻。
 *
 * 开场帧不参与:开场时还没有人出局,这一段的终帧必须与稳态未出局帧逐像素一致。
 */
export type EliminationPlan = {
  /** 该座位这一刻出局了几帧。没出过局(或入口未传本计划)时是 0。 */
  readonly ageOf: (index: number, seat: number) => number;
};

export const eliminationPlanOf = (input: {
  readonly frames: readonly TimelineFrame[];
}): EliminationPlan => {
  const starts = new Map<number, number>();
  for (const frame of input.frames) {
    if (frame.stage === "opening" || frame.hold === true) continue;
    for (const player of frame.tick.players) {
      if (player.alive || starts.has(player.index)) continue;
      starts.set(player.index, frame.index);
    }
  }
  return {
    ageOf: (index, seat) => {
      const start = starts.get(seat);
      return start === undefined ? 0 : Math.max(0, index - start);
    },
  };
};

/**
 * 一座展位的完整画法:石板 + 立绘 + 数据牌。`call` 是数据牌下半的文案(undefined = 三组数字)。
 *
 * 在场与出局只差立绘与数据牌下半两块,其余几何长得一样——这也是淡入能拿两版叠出来的前提。
 */
const paintBooth = (
  ctx: SKRSContext2D,
  stage: StageAssets | undefined,
  seat: SeatView,
  booth: Booth,
  tick: ReplayTickLine,
  portrait: Portrait | undefined,
  call: string | undefined,
  combat?: CombatPlan,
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

  drawBoard(ctx, stage, seat, booth, tick, call, combat);
};

/**
 * 稳态展位:石板 + 立绘 + 数据牌。开屏终帧也走这里,保证两侧逐像素一致。
 *
 * 出局是**原位谢幕**:只在展位内换立绘与数据牌文案,石台、位置、名次一律不动。
 * 淡入按原型 `Image.blend(raw, card, (age+1)/5)` 同一式子:先在在场态上整座画一遍,
 * 再把出局态按当前不透明度叠上去——两版相同的部分(石板、位置、名字)叠上去等于没动。
 */
export const drawSettled = (
  ctx: SKRSContext2D,
  stage: StageAssets | undefined,
  seat: SeatView,
  booth: Booth,
  tick: ReplayTickLine,
  portrait: Portrait | undefined,
  state: SettledState = STANDING,
  combat?: CombatPlan,
): void => {
  if (!state.eliminated) {
    paintBooth(ctx, stage, seat, booth, tick, portrait, boardCallOf(false), combat);
    return;
  }
  const fade = Math.max(0, Math.min(1, state.fade));
  if (fade < 1) {
    paintBooth(ctx, stage, seat, booth, tick, portrait, boardCallOf(false), combat);
  }
  // 出局姿态缺席时退回在场态的图,但文案照改——文案是判据,不能因为缺图就不显示。
  ctx.save();
  ctx.globalAlpha = fade;
  paintBooth(
    ctx,
    stage,
    seat,
    booth,
    tick,
    eliminatedArtOf(stage, seat) ?? portrait,
    boardCallOf(true),
    combat,
  );
  ctx.restore();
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

/** 亮相名字牌下两行小字的字号与行高(成片像素)。 */
/**
 * 亮相名字牌的排版(成片像素):名字字号与基线、小字字号与行高、竖条、横向内缩。
 *
 * 名字与小字必须**同一处调**:只改一个,块的宽度与行距就不成一个比例了(名字很大、小字
 * 挤成两条细线)。因数写成常量、下面全部引用它,调一处就整块跟着变。
 *
 * `TAG_DY` 单独一层:整块上移靠它,与行距无关。
 */
const TAG_NAME_SIZE = 34;
const TAG_NAME_BASELINE = 26;
const TAG_NOTE_SIZE = 24;
const TAG_NOTE_LINE = 34;
const TAG_BAR = { dy: 8, width: 6, height: 22 } as const;
const TAG_TEXT_DX = 18;
const TAG_DY = -198;
/** 名次顶替竖条时,名次与名字之间的间距(成片像素)。 */
const RANK_NAME_GAP = 10;

/**
 * 小字第一行的名次前缀(`#2 · 总分 …` 的 `#2`):名次不留在数字流里,挪到名字前面占竖条的位置。
 * 认不出前缀(普通两行小字)时返回 `null`,走原来的竖条路径。
 */
const rankPrefixOf = (line: string): { readonly rank: number; readonly rest: string } | null => {
  const match = /^#(\d+) · (.*)$/.exec(line);
  if (match === null) {
    return null;
  }
  return { rank: Number(match[1]), rest: match[2] ?? "" };
};

/**
 * 亮相名字牌的**块宽**:名字与大字里较宽的那一行。
 *
 * 右列座位(U 1 / 2)以块右缘对齐,只量名字就会让下面长长的小字探出立绘:所以宽度由
 * 整块最宽一行决定,对齐与绘图用同一个数(第二个家会在某次调字号时错开)。
 */
export const nameTagWidthOf = (
  ctx: SKRSContext2D,
  name: string,
  lines: readonly string[],
): number => {
  ctx.font = font(TAG_NAME_SIZE);
  let width = ctx.measureText(name).width;
  const prefix = lines[0] !== undefined ? rankPrefixOf(lines[0]) : null;
  if (prefix !== null) {
    width += ctx.measureText(`#${String(prefix.rank)}`).width + RANK_NAME_GAP;
  }
  ctx.font = font(TAG_NOTE_SIZE);
  lines.forEach((line, index) => {
    const text = index === 0 && prefix !== null ? prefix.rest : line;
    width = Math.max(width, noteLineWidthOf(ctx, text));
  });
  return width;
};

/** 小字分段的角色:标签降亮、数值提亮、第 1 名次数金、第 4 名次数暗红。 */
type NoteRunKind = "label" | "value" | "gold" | "last";

type NoteRun = { readonly text: string; readonly kind: NoteRunKind };

const NOTE_COLORS: Readonly<Record<NoteRunKind, string>> = {
  label: "rgba(244,247,222,0.55)",
  value: "rgb(244,247,222)",
  gold: "rgb(255,205,77)",
  last: "rgba(255,138,128,0.9)",
};

/** 标签与数值之间的间距(不是一个空格——开屏两秒内要能一眼分清「名」和「数」)。 */
const NOTE_GAP = "  ";

/**
 * 一行小字切成带角色的段:按 ` · ` 分项,每项再按首个空格切成标签与数值。
 *
 * 认得的形状只有战绩小字的两种项:「第N 数」(名次分布)与「标签 数」(总分/吃鸡率),
 * 外加「数 标签」(局数项,数字在前)。认不出的整项按数值色整段画——普通字符串的
 * 观感与加分段之前一致,加分段只发生在战绩行上。
 */
const noteRunsOf = (line: string): readonly NoteRun[] => {
  const runs: NoteRun[] = [];
  line.split(" · ").forEach((segment, index) => {
    if (index > 0) {
      runs.push({ text: " · ", kind: "label" });
    }
    const rankMatch = /^第([1-4]) (.+)$/.exec(segment);
    if (rankMatch !== null) {
      const rank = rankMatch[1];
      runs.push({ text: `第${rank ?? ""}`, kind: "label" });
      runs.push({ text: NOTE_GAP, kind: "label" });
      runs.push({
        text: rankMatch[2] ?? "",
        kind: rank === "1" ? "gold" : rank === "4" ? "last" : "value",
      });
      return;
    }
    const gapAt = segment.indexOf(" ");
    if (gapAt < 0) {
      runs.push({ text: segment, kind: "value" });
      return;
    }
    const head = segment.slice(0, gapAt);
    const tail = segment.slice(gapAt + 1);
    if (/^[0-9]/.test(head)) {
      runs.push({ text: head, kind: "value" });
      runs.push({ text: NOTE_GAP, kind: "label" });
      runs.push({ text: tail, kind: "label" });
    } else {
      runs.push({ text: head, kind: "label" });
      runs.push({ text: NOTE_GAP, kind: "label" });
      runs.push({ text: tail, kind: "value" });
    }
  });
  return runs;
};

/** 一行小字的总宽(与逐段绘制同一处量法,右列对齐不会因为加宽间距而顶出去)。 */
const noteLineWidthOf = (ctx: SKRSContext2D, line: string): number =>
  noteRunsOf(line).reduce((sum, run) => sum + ctx.measureText(run.text).width, 0);

/** 一行小字逐段画:影子一遍、着色一遍,段与段之间无重叠,顺序画即可。 */
const drawNoteLine = (ctx: SKRSContext2D, line: string, x: number, base: number): void => {
  let cx = x;
  for (const run of noteRunsOf(line)) {
    ctx.fillStyle = "rgba(21,30,36,0.86)";
    ctx.fillText(run.text, cx + 1, base + 2);
    ctx.fillStyle = NOTE_COLORS[run.kind];
    ctx.fillText(run.text, cx, base);
    cx += ctx.measureText(run.text).width;
  }
};

/**
 * 亮相时挂在人物内侧的名字牌:阵营色小竖条 + 名字 + 至多两行小字 + 影。
 *
 * 小字是**可选输入的显影**:没有 `lines` 时画出来的东西与加这一栏之前逐像素相同
 * (字型、坐标、颜色均未变),因此不带 `--record` 的渲染仍然与旧片逐字节一致。第一行带
 * `#N` 名次前缀时,名次挪到名字前面占竖条的位置(阵营色,与竖条同色),竖条只在没有名次前缀时画;
 * 此时两行小字的左缘与名次对齐(竖条的旧位置),不与名字对齐。
 */
const drawNameTag = (
  ctx: SKRSContext2D,
  name: string,
  lines: readonly string[],
  color: string,
  x: number,
  y: number,
  alpha: number,
): void => {
  void NOTE_SIZE;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  const prefix = lines[0] !== undefined ? rankPrefixOf(lines[0]) : null;
  let textX = x + TAG_TEXT_DX;
  ctx.font = font(TAG_NAME_SIZE);
  if (prefix !== null) {
    const rankText = `#${String(prefix.rank)}`;
    const rankWidth = ctx.measureText(rankText).width;
    ctx.fillStyle = "rgba(21,30,36,0.86)";
    ctx.fillText(rankText, x + 1, y + TAG_NAME_BASELINE + 2);
    ctx.fillStyle = color;
    ctx.fillText(rankText, x, y + TAG_NAME_BASELINE);
    textX = x + rankWidth + RANK_NAME_GAP;
  } else {
    ctx.fillStyle = color;
    roundRect(ctx, x, y + TAG_BAR.dy, TAG_BAR.width, TAG_BAR.height, 2);
    ctx.fill();
  }
  ctx.fillStyle = "rgba(21,30,36,0.86)";
  ctx.fillText(name, textX + 1, y + TAG_NAME_BASELINE + 2);
  ctx.fillStyle = "rgb(244,247,222)";
  ctx.fillText(name, textX, y + TAG_NAME_BASELINE);
  // 小字逐行往下排:比名字小一号;行内分段着色(标签降亮、数值提亮、第 1 金、第 4 暗红),
  // 让它读起来是注释而不是第二个名字,同时两秒内分得清「名」与「数」。有名次前缀时
  // 小字左缘与名次对齐(落在原竖条位置),不与名字(名次之后)对齐。
  const noteX = prefix !== null ? x : textX;
  ctx.font = font(TAG_NOTE_SIZE);
  lines.forEach((line, index) => {
    const base = y + TAG_NAME_BASELINE + TAG_NOTE_LINE * (index + 1);
    drawNoteLine(ctx, index === 0 && prefix !== null ? prefix.rest : line, noteX, base);
  });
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
  combat?: CombatPlan,
): void => {
  const booths = boothsOf(seats);
  if (timeSec >= OPENING_END) {
    for (const seat of seats) {
      const booth = booths.find((candidate) => candidate.seat === seat.seat);
      if (booth !== undefined)
        drawSettled(ctx, stage, seat, booth, tick, portraits.get(seat.seat), STANDING, combat);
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

    // 亮相名字牌:从亮相位置淡出。宽度取整块最宽一行,右列以块右缘对齐。
    if (tagOff < 1) {
      const tag = labelOf(seat);
      const lines = seat.record ?? [];
      const width = nameTagWidthOf(ctx, tag, lines);
      const tagX = seat.seat === 0 || seat.seat === 3 ? start[0]! + 162 : start[0]! - 157 - width;
      drawNameTag(ctx, tag, lines, seat.color, tagX, start[1]! + TAG_DY, 1 - tagOff);
    }

    // 数据牌:在最后 34% 位移里淡入。开场不表现任何出局态——还没有人出局,文案恒为三组数字。
    if (plateIn > 0) {
      ctx.save();
      ctx.globalAlpha = plateIn;
      drawBoard(ctx, stage, seat, booth, tick, boardCallOf(false), combat);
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
