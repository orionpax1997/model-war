/**
 * 帧元数据(`frames.manifest.json`):第二段(字幕/解说/音效)唯一要读的东西。
 *
 * ── 为什么它和 mp4 一起落盘 ──
 *
 * 观战视频分两段建:第一段只画事实(静音画面),第二段在事实之上加情绪(字幕、音效、解说)。
 * 第二段**不许重新爬回放**:重新爬一遍就是第二套取数逻辑,两套一旦分叉,字幕说的 tick 与画面
 * 上的 tick 不是同一件事,而画面上没有任何一处会显示这个错位。
 *
 * 所以第一段把「每帧是哪一 tick、成片里第几秒、这一帧有哪些事件、四座资源与存活」写进一份
 * 与画面同源的 JSON。第二段只读它 + 回放原文(查事件属主)。
 *
 * ── 事件不在这里补属主 ──
 *
 * `kind` + `subjectId` 是回放**原生**的两栏。属主(尤其死者属主)要回查相邻 tick,那一步在
 * `subjectOwnerOf` 里,由消费者按需调用。这里补一份就等于给「同一条事实」建第二个家,
 * 而它会被 `craft` 出来的值悄悄改写。
 */

import type { ReplayTickLine } from "@model-war/replay";

import type { SeatView } from "./replay-frame.js";
import { FPS } from "./timeline.js";
import type { TimelineFrame } from "./timeline.js";

/** 一帧在成片里的元数据。字段名即 JSON 键名,后一段按名读。 */
export type FrameManifest = {
  readonly frame: number;
  readonly tick: number;
  /** 该帧在成片里的起点(秒)。跳段之后**不是** `tick / FPS`(理由见 `timeline.ts`)。 */
  readonly timeSec: number;
  readonly events: readonly { readonly kind: string; readonly subjectId: number }[];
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
  readonly manifest: readonly FrameManifest[];
};

const manifestOf = (frame: TimelineFrame, seats: readonly SeatView[]): FrameManifest => {
  const tick: ReplayTickLine = frame.tick;
  return {
    frame: frame.index,
    tick: tick.tick,
    timeSec: frame.timeSec,
    events: tick.events.map((event) => ({ kind: event.kind, subjectId: event.subjectId })),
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
}): RenderManifest => ({
  replay: input.replay,
  map: input.map,
  mapHash: input.mapHash,
  mode: input.mode,
  fps: FPS,
  frames: input.frames.length,
  manifest: input.frames.map((frame) => manifestOf(frame, input.seats)),
});
