/**
 * 帧元数据(`frames.manifest.json`):字幕/解说层唯一要读的东西。
 *
 * ── 为什么它和 mp4 一起落盘 ──
 *
 * 观战视频分两段建:第一段(`modelwar render`)画事实,并在事实之上加战况动效与音效;
 * 第二段(字幕、解说)只加**文字与人声**。第二段**不许重新爬回放**:重新爬一遍就是第二套
 * 取数逻辑,两套一旦分叉,字幕说的 tick 与画面上的 tick 不是同一件事,而画面上没有任何一处
 * 会显示这个错位。
 *
 * 音效归第一段,不归第二段:它和动效读同一份推导(`battle-fx.ts` 的 `cuesOf`),而那一步
 * 消费的正是本文件逐帧记下的 tick 与事件。放到第二段就要在那里再推导一遍,于是同一记受击
 * 会有两个时刻。
 *
 * 所以第一段把「每帧是哪一 tick、成片里第几秒、这一帧有哪些事件、四座资源与存活」写进一份
 * 与画面同源的 JSON。第二段只读它 + 回放原文(查事件属主)。
 *
 * ── 事件归因原样透传 ──
 *
 * 回放事件自带归因栏时(`site-captured` 的点位/属主/驱动者/耗时、`unit-destroyed`
 * 的 `killer*`,见 schema 的 `ReplayEvent`),本文件**原样带出**,不裁剪也不补:
 * 它们是发射那一刻的事实,不是在这里推导的第二份家。旧回放没有这些栏,透传后
 * 就只有 `kind` + `subjectId` 两栏——与从前逐字相同。属主回查(`subjectOwnerOf`)
 * 仍是给**没有归因栏的旧事件**的兜底,不是主路。
 */

import { closeSync, openSync, writeSync } from "node:fs";

import type { ReplayEvent, ReplayResultLine, ReplayTickLine } from "@model-war/replay";

import type { SeatView } from "./replay-frame.js";
import type { ClashManifest } from "./clash.js";
import { FPS } from "./timeline.js";
import type { TimelineFrame } from "./timeline.js";

/**
 * 终局事实:名次、原因、领土分。**原样引用回放的 `result` 行**(只去掉 `type`),
 * 不在这里另定一套名次语义——`rankings[i]` 就是座位 i 的名次。
 *
 * 它必须进帧表:结算段在成片尾部,而第二段(字幕/解说)**不许重新爬回放**。没有这一份,
 * 结算帧就是一段没人知道谁赢了的三秒钟画面。
 */
export type ResultManifest = Omit<ReplayResultLine, "type">;

/** 一帧在成片里的元数据。字段名即 JSON 键名,后一段按名读。 */
export type FrameManifest = {
  readonly frame: number;
  readonly tick: number;
  /**
   * 成片阶段。开场帧的 `tick` 是 0,但它是**亮相**不是第 0 回合的战况;
   * 结算帧的 `tick` 是末 tick,但它画的是另一块画面、不带战况事件。
   * 消费者必须先看这一栏再决定是否把 `events` 当战况播报。
   */
  readonly stage: "opening" | "battle" | "result";
  /** 该帧在成片里的起点(秒)。跳段之后**不是** `tick / FPS`(理由见 `timeline.ts`)。 */
  readonly timeSec: number;
  readonly events: readonly ReplayEvent[];
  readonly unitsCount: number;
  readonly resources: readonly number[];
  readonly alive: readonly boolean[];
  readonly seats: readonly SeatView[];
};

/** 一份成片的帧元数据表。`mode`/`fps` 进文件头,消费者据此解释 `timeSec`。 */
export type RenderManifest = {
  readonly replay: string;
  readonly map: string;
  readonly mapHash: string;
  readonly mode: string;
  readonly fps: number;
  readonly frames: number;
  /** 回放末行 `result`(去掉 `type`)。缺 `result` 行的回放不出结算段,所以这一栏可选。 */
  readonly result?: ResultManifest;
  readonly manifest: readonly FrameManifest[];
  /**
   * 交战聚合(见 `./clash.js`):从 tick 行派生的一次交战窗。渲染时恒有(无交战即空数组);
   * 缺这一栏的 manifest 是未派生过的旧形状,消费者按「没有交战聚合」读即可。
   */
  readonly clashes?: readonly ClashManifest[];
};

/** 一帧的元数据行(首行导出:流式写帧表与全量组装共用同一份形状)。 */
export const frameManifestOf = (
  frame: TimelineFrame,
  seats: readonly SeatView[],
): FrameManifest => {
  const tick: ReplayTickLine = frame.tick;
  return {
    frame: frame.index,
    tick: tick.tick,
    stage: frame.stage ?? "battle",
    timeSec: frame.timeSec,
    events: frame.hold ? [] : tick.events.map((event) => ({ ...event })),
    unitsCount: tick.units.length,
    resources: tick.players.map((player) => player.resources),
    alive: tick.players.map((player) => player.alive),
    seats,
  };
};

/** 由帧序列 + 座位表组装整份 manifest。 */
export const renderManifestOf = (input: {
  readonly replay: string;
  readonly map: string;
  readonly mapHash: string;
  readonly mode: string;
  readonly frames: readonly TimelineFrame[];
  readonly seats: readonly SeatView[];
  readonly result?: ReplayResultLine | undefined;
  /** 交战聚合;由渲染路径用 `clashesOf(ticks)` 算好传入。缺省即不出这一栏(旧形状)。 */
  readonly clashes?: readonly ClashManifest[] | undefined;
}): RenderManifest => ({
  replay: input.replay,
  map: input.map,
  mapHash: input.mapHash,
  mode: input.mode,
  fps: FPS,
  frames: input.frames.length,
  ...(input.result === undefined
    ? {}
    : {
        result: {
          rankings: input.result.rankings,
          reason: input.result.reason,
          territoryScores: input.result.territoryScores,
        },
      }),
  manifest: input.frames.map((frame) => frameManifestOf(frame, input.seats)),
  ...(input.clashes === undefined ? {} : { clashes: input.clashes }),
});

/** 把一段已带相对缩进的 JSON 文本嵌进外层:首行不加,后续每行加 `pad`。 */
const indentDeep = (text: string, pad: string): string =>
  text
    .split("\n")
    .map((line, at) => (at === 0 ? line : pad + line))
    .join("\n");

/**
 * 流式写整份帧表:逐帧算、逐帧落盘,内存与帧数无关(全量版把每帧对象与整串都先建在内存里)。
 *
 * 输出与 `renderManifestOf` 的 `JSON.stringify(…, null, 2)` 逐字节相同、大括号与键序不变:
 * 头部字段逐个写,帧行用同一份两空格缩进嵌进 `manifest` 数组。调用方把它写到临时路径,
 * 编码成功后 rename 成正式名——失败时临时文件随 staging 一起删,不留半份帧表冒充成功。
 */
export const writeRenderManifestFile = (
  path: string,
  input: {
    readonly replay: string;
    readonly map: string;
    readonly mapHash: string;
    readonly mode: string;
    readonly frames: Iterable<TimelineFrame>;
    readonly frameCount: number;
    readonly seats: readonly SeatView[];
    readonly result?: ReplayResultLine | undefined;
    readonly clashes?: readonly ClashManifest[] | undefined;
  },
): void => {
  const fd = openSync(path, "w");
  const put = (text: string): void => {
    writeSync(fd, text);
  };
  try {
    put("{\n");
    put(`  "replay": ${JSON.stringify(input.replay)},\n`);
    put(`  "map": ${JSON.stringify(input.map)},\n`);
    put(`  "mapHash": ${JSON.stringify(input.mapHash)},\n`);
    put(`  "mode": ${JSON.stringify(input.mode)},\n`);
    put(`  "fps": ${String(FPS)},\n`);
    put(`  "frames": ${String(input.frameCount)},\n`);
    if (input.result !== undefined) {
      const result = {
        rankings: input.result.rankings,
        reason: input.result.reason,
        territoryScores: input.result.territoryScores,
      };
      put(`  "result": ${indentDeep(JSON.stringify(result, null, 2), "  ")},\n`);
    }
    put('  "manifest": [');
    let first = true;
    for (const frame of input.frames) {
      const row = JSON.stringify(frameManifestOf(frame, input.seats), null, 2);
      put(`${first ? "\n    " : ",\n    "}${indentDeep(row, "    ")}`);
      first = false;
    }
    put(first ? "]" : "\n  ]");
    if (input.clashes !== undefined) {
      put(`,\n  "clashes": ${indentDeep(JSON.stringify(input.clashes, null, 2), "  ")}`);
    }
    put("\n}\n");
  } finally {
    closeSync(fd);
  }
};
