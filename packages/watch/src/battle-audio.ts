/**
 * 战场音效:先定「响什么、什么时候响」,再把它们合成成一条音轨,交给 ffmpeg 与画面合流。
 *
 * ── 判据是「战况入拍」，不是「每个事件都响一声」 ──
 *
 * 每个事件各响一下,音色再好,打起来也会挤成一串提示音(这是试听原型里第一轮的问题)。
 * 所以本模块把「事实」与「响法」分开:`battle-fx.ts` 给出全部可推导的事实,这里只决定挑哪些、
 * 什么时候响:
 *
 * 1. **里程碑不移时**——开场归位、占点完成、矿点采尽、首次接触、淘汰、终局。这些正是画面
 *    在讲的事,声音必须贴在那一刻,不能被节拍推走。
 * 2. **日常声让位**——采集/交付/出生只在没打仗、也没挨着里程碑时响,且各有最小间隔。
 *    脚步与「占点过半」静音:画面上有进度弧,声音再加一层只会更吵。
 * 3. **交手才入拍**——受击与阵亡密集的那几拍才起鼓与低音。一次交手择一落拍,**只往后挪、
 *    不往前抢**(提前响等于预告还没发生的事);超过 240ms 就丢掉,不补一串迟到的声。
 * 4. **打散了就退回去**——连续三拍没有命中就撤掉节拍层,不留一条空鼓点铺满全片。
 *
 * 节拍层是**配乐**,不是事实:它只在有战况时存在,音量始终低于里程碑,而且它落在的拍点
 * 上确实有交手(见第 3 条)。它不回答「这里发生了什么」,只提供节奏。
 *
 * ── 声音从哪来 ──
 *
 * 全部由本文件合成:带包络的谐波叠层(木质、钟、短促电子音)、滤波噪声(砂石、闷击、气流)。
 * 不含任何第三方采样,所以随仓库分发没有授权问题,也不需要外部素材文件。
 *
 * ── 为什么是 WAV 而不是别的容器 ──
 *
 * ffmpeg 认得 WAV,而 WAV 的封装只有 44 字节头 + 裸 PCM,不需要编解码器依赖,也不需要在
 * Node 里塞一个音频库。写成单声道/立体声 PCM 之后 `-c:a aac` 交给 ffmpeg。
 */

import { closeSync, openSync, writeSync } from "node:fs";

import type { Cue, CueKind } from "./battle-fx.js";

/** 采样率。32kHz 足够这些短促的中频音,比 44.1k 少 27% 的合成量。 */
export const AUDIO_RATE = 32_000;

/** 节拍间隔(秒)。120 BPM,全片同速:密度来自层数,不来自变速。 */
const BEAT = 0.5;

/** 里程碑:必须贴在发生那一刻。 */
const LANDMARKS: ReadonlySet<CueKind> = new Set<CueKind>([
  "captured",
  "depleted",
  "contact",
  "eliminated",
  "victory",
]);

/** 交手类:可能被推到拍点上。 */
const COMBAT: ReadonlySet<CueKind> = new Set<CueKind>(["impact", "destroyed"]);

/** 日常类:只在闲着的时候响,值是最小间隔(秒)。 */
const ROUTINE_GAP: Readonly<Partial<Record<CueKind, number>>> = {
  gather: 0.86,
  deposit: 0.45,
  spawn: 0.9,
};

/** 里程碑附近的静默半径(秒):日常声不挤在它前后。 */
const LANDMARK_QUIET = 0.22;

/** 一次交手最多往后挪多少秒才允许落拍。超过就丢掉。 */
const BEAT_WINDOW = 0.241;

/** 各类声音的基准音量。里程碑最高,日常最低。 */
const GAIN: Readonly<Record<CueKind | "opening", number>> = {
  opening: 0.71,
  walk: 0.11,
  gather: 0.27,
  deposit: 0.36,
  spawn: 0.26,
  depleted: 0.48,
  progress: 0.22,
  captured: 0.66,
  contact: 0.62,
  impact: 0.49,
  destroyed: 0.56,
  eliminated: 0.65,
  victory: 0.84,
};

/** 节拍层的音量:低音与短点,永远压在里程碑之下。 */
const GROOVE_GAIN = {
  low: 0.36,
  bass: 0.22,
  fifth: 0.19,
  turn: 0.2,
  click: 0.2,
} as const;

/** 音轨上可以出现的声音名:回放事实 + 开场这一声 + 节拍层。 */
export type AudioCue =
  | CueKind
  | "opening"
  | "beat-low"
  | "beat-bass"
  | "beat-fifth"
  | "beat-turn"
  | "beat-click";

/** 一条要响的声音。`time` 是成片时间轴上的秒数,`pan` 是 -1(全左)..1(全右)。 */
export type AudioNote = {
  readonly cue: AudioCue;
  readonly time: number;
  readonly gain: number;
  readonly pan: number;
};

/** 播放策略的结果。`notes` 按时间升序。 */
export type AudioPlan = {
  readonly notes: readonly AudioNote[];
  /** 有鼓的时段(秒),给断言与调试看:哪些区间进了拍。 */
  readonly grooves: readonly { readonly from: number; readonly to: number }[];
};

export type AudioPlanInput = {
  readonly cues: readonly Cue[];
  /** 每个回放 tick 在成片时间轴上的起点(秒)。开场帧不属于任何 tick,故不在表里。 */
  readonly tickTime: ReadonlyMap<number, number>;
  /** 开场归位的时刻(成片时间轴)。开场声挂在它上面。 */
  readonly openingAt: number;
  /** 成片总长(秒)。音轨必须与它同长,否则尾部突兀截断。 */
  readonly durationSec: number;
};

const snap = (value: number): number => Math.round(value * 1000) / 1000;

/** 升序表里落在半开区间 [low, high) 的元素个数。 */
const countBetween = (sorted: readonly number[], low: number, high: number): number => {
  let count = 0;
  for (const value of sorted) {
    if (value >= high) break;
    if (value >= low) count += 1;
  }
  return count;
};

/** 一次交手的真实时刻(秒)。`tickTime` 里没有的 tick 说明它被跳段丢掉了,那些不算。 */
const hitTimesOf = (
  cues: readonly Cue[],
  tickTime: ReadonlyMap<number, number>,
): readonly number[] =>
  cues
    .filter((cue) => COMBAT.has(cue.kind))
    .flatMap((cue) => {
      const time = tickTime.get(cue.tick);
      return time === undefined ? [] : [time];
    })
    .sort((a, b) => a - b);

/**
 * 节拍层在哪些拍上是活的。
 *
 * 判据是「这一拍附近真的挨打」:≥2 次命中才起鼓,连续三拍没有命中就撤。一段长时间对峙里
 * 因此不会留下一条没人打的鼓点。`anchor` 取首次接触——观众听到的第一拍与画面上第一次交战
 * 同源,而不是从开场音乐硬起。
 */
const groovesOf = (
  hits: readonly number[],
  anchor: number,
  durationSec: number,
): readonly { readonly index: number; readonly count: number }[] => {
  if (hits.length === 0) return [];
  const end = Math.min(Math.max(...hits), durationSec);
  const beats: { index: number; count: number }[] = [];
  let live = false;
  let silent = 0;
  for (let index = 0; ; index += 1) {
    const time = anchor + index * BEAT;
    if (time > end + BEAT) break;
    const around = countBetween(hits, time - 0.75, time + 0.5);
    const raw = countBetween(hits, time - 0.44, time + 0.21);
    live = live || around >= 2;
    silent = raw === 0 ? silent + 1 : 0;
    if (silent >= 3) live = false;
    if (live) beats.push({ index, count: around });
  }
  return beats;
};

/**
 * 播放策略。纯函数:同样的输入必然得到同一份 notes(可用断言钉住)。
 *
 * 这是本模块**唯一**决定「响什么」的地方;下面的合成与混音只按它执行。
 */
export const audioPlanOf = (input: AudioPlanInput): AudioPlan => {
  const hits = hitTimesOf(input.cues, input.tickTime);
  const contact = input.cues.find((cue) => cue.kind === "contact");
  const anchor =
    contact === undefined
      ? (hits[0] ?? input.openingAt)
      : (input.tickTime.get(contact.tick) ?? input.openingAt);
  const beats = groovesOf(hits, anchor, input.durationSec);
  const grooveIndex = new Set(beats.map((beat) => beat.index));

  const notes: AudioNote[] = [];
  const pan = (cue: Cue): number => Math.max(-1, Math.min(1, ((cue.at.x - 960) / 960) * 0.75));
  const add = (cue: CueKind | "opening", time: number, at: number, scale = 1): void => {
    notes.push({ cue, time: snap(time), gain: GAIN[cue] * scale, pan: at });
  };
  const landmarkTimes = input.cues
    .flatMap((cue) => {
      const time = input.tickTime.get(cue.tick);
      return LANDMARKS.has(cue.kind) && time !== undefined ? [time] : [];
    })
    .sort((a, b) => a - b);
  const combatTimes = hits;
  const beatOf = (time: number): number | undefined => {
    // 落拍只往后:最近的整拍就是 `ceil`。窗口之外不落拍。
    const index = Math.ceil((time - anchor) / BEAT - 1e-9);
    const slot = snap(anchor + index * BEAT);
    if (slot - time > BEAT_WINDOW) return undefined;
    return grooveIndex.has(index) ? index : undefined;
  };

  // 一次交手择一落拍:同一拍上阵亡优先于受击,不给同一拍叠两个来源。
  const landed = new Map<number, Cue>();
  const last = new Map<string, number>();
  const lastRoutine = { at: -100 };
  for (const cue of input.cues) {
    const time = input.tickTime.get(cue.tick);
    if (time === undefined) continue;
    if (cue.kind === "walk" || cue.kind === "progress") continue;
    if (LANDMARKS.has(cue.kind)) {
      add(cue.kind, time, pan(cue));
      last.set(cue.kind, time);
      continue;
    }
    if (COMBAT.has(cue.kind)) {
      const beat = beatOf(time);
      if (beat !== undefined) {
        const held = landed.get(beat);
        if (held === undefined || (held.kind === "impact" && cue.kind === "destroyed")) {
          landed.set(beat, cue);
        }
        continue;
      }
      // 没进拍:仍可响,但不要在 0.13~0.18 秒内叠两个,也不要和刚落的阵亡撞在一起。
      const window = cue.kind === "destroyed" ? 0.18 : 0.28;
      if (time - (last.get("combat") ?? -100) < window) continue;
      if (cue.kind === "impact" && countBetween(combatTimes, time - 0.13, time + 0.18) > 1)
        continue;
      add(cue.kind, time, pan(cue), 0.86);
      last.set("combat", time);
      continue;
    }
    // 日常声:让位给里程碑、交手与节拍。
    const gap = ROUTINE_GAP[cue.kind];
    if (gap === undefined) continue;
    if (countBetween(landmarkTimes, time - LANDMARK_QUIET, time + LANDMARK_QUIET + BEAT) > 0)
      continue;
    if (countBetween(combatTimes, time - 0.23, time + 0.18) > 0) continue;
    if (beatOf(time) !== undefined) continue;
    if (time - lastRoutine.at < 0.32) continue;
    if (time - (last.get(cue.kind) ?? -100) < gap) continue;
    lastRoutine.at = time;
    last.set(cue.kind, time);
    add(cue.kind, time, pan(cue), cue.kind === "deposit" ? 0.7 : 0.52);
  }

  // 开场这一声不属于任何 tick,单独挂。
  notes.push({
    cue: "opening",
    time: snap(input.openingAt),
    gain: GAIN["opening"],
    pan: 0,
  });

  for (const [beat, cue] of landed) {
    const time = snap(anchor + beat * BEAT);
    add(cue.kind, time, pan(cue), cue.kind === "destroyed" ? 0.65 : 0.77);
  }

  // 节拍层:低音与短点,两小节一句,重拍加强。
  for (const { index, count } of beats) {
    const time = anchor + index * BEAT;
    const phase = index % 8;
    const heavy = count >= 5;
    if (phase % 2 === 0 || heavy) {
      notes.push({
        cue: "beat-low",
        time: snap(time),
        gain: GROOVE_GAIN.low * (phase % 4 === 0 ? 1 : 0.58),
        pan: 0,
      });
    }
    const root =
      phase === 0
        ? "beat-bass"
        : phase === 2
          ? "beat-fifth"
          : phase === 4
            ? "beat-bass"
            : phase === 6
              ? "beat-turn"
              : undefined;
    if (root !== undefined) {
      notes.push({
        cue: root,
        time: snap(time + 0.02),
        gain: phase % 4 === 0 ? GROOVE_GAIN.bass : GROOVE_GAIN.fifth,
        pan: 0,
      });
    }
    if (heavy && phase % 2 === 1) {
      notes.push({
        cue: "beat-click",
        time: snap(time + 0.25),
        gain: GROOVE_GAIN.click,
        pan: phase % 4 === 1 ? -0.1 : 0.1,
      });
    }
  }

  notes.sort((a, b) => a.time - b.time);
  return {
    notes,
    grooves: beats.map((beat) => {
      const from = snap(anchor + beat.index * BEAT);
      return { from, to: snap(from + BEAT) };
    }),
  };
};

// ---------------------------------------------------------------------------
// 合成
// ---------------------------------------------------------------------------

type Shape = "chip" | "wood" | "bell" | "thud" | "grit" | "air" | "sin";

/** 一层声音。`to` 是结束频率(扫频);不给就是定音。 */
type Layer = {
  readonly shape: Shape;
  readonly at: number;
  readonly length: number;
  readonly from: number;
  readonly to?: number;
  readonly amp?: number;
};

const TAU = Math.PI * 2;

/** 确定性伪随机:同一份回放两次渲染出逐字节相同的音轨。 */
const noiseOf = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) / 0xffffffff / 0.5 - 1;
  };
};

const tone = (
  shape: Shape,
  at: number,
  length: number,
  from: number,
  to?: number,
  amp = 1,
): Layer => ({
  shape,
  at,
  length,
  from,
  ...(to === undefined ? {} : { to }),
  amp,
});
const series = (
  shape: Shape,
  notes: readonly number[],
  gap: number,
  length: number,
  at = 0,
  amp = 1,
): readonly Layer[] =>
  notes.map((frequency, index) =>
    tone(shape, at + index * gap, length, frequency, undefined, amp * (1 - 0.05 * index)),
  );
const grit = (at: number, length = 0.12, from = 4800, to = 1100, amp = 0.8): Layer =>
  tone("grit", at, length, from, to, amp);
const drum = (at: number, length = 0.17, from = 145, to = 51, amp = 1): Layer =>
  tone("thud", at, length, from, to, amp);

/**
 * 各类声音的配方。每一条都是若干层的叠加,和试听原型第一轮(A)同一套音色——
 * 试听结论是「原版好听,但密度过多有些吵」,所以音色沿用,密度由上面的播放策略收紧。
 */
const RECIPES: Readonly<Record<string, readonly Layer[]>> = {
  // 偏移对齐开场曲线(watch-screen):低音踩起步(1.9s)、收尾琶音踩到位前(4.35s);
  // 曲线再改时这里要跟着改——声音与画面各走各的表是最常见的错位来源。
  opening: [
    ...series("chip", [220, 330, 440, 660], 0.125, 0.26, 0, 0.72),
    tone("chip", 1.9, 1.65, 165, 75, 0.21),
    tone("wood", 3.0, 1.18, 235, 160, 0.22),
    ...series("chip", [523, 659, 784], 0.125, 0.49, 4.35),
  ],
  walk: [tone("chip", 0, 0.066, 158, 93), grit(0, 0.045, 2500, 770, 0.34)],
  gather: [tone("chip", 0, 0.085, 865, 340), grit(0, 0.095, 5500, 1400, 0.67)],
  deposit: [...series("chip", [410, 665], 0.083, 0.13), tone("wood", 0.023, 0.12, 165, 88, 0.45)],
  spawn: [...series("chip", [363, 723], 0.073, 0.15)],
  depleted: [tone("chip", 0, 0.26, 530, 142), tone("chip", 0.12, 0.15, 245, 92, 0.55)],
  progress: [tone("chip", 0, 0.1, 474, 518)],
  captured: [
    ...series("chip", [523, 784, 1047], 0.062, 0.18),
    tone("chip", 0.123, 0.23, 523, undefined, 0.32),
  ],
  contact: [...series("chip", [281, 426], 0.14, 0.22), tone("chip", 0.15, 0.17, 207, 160, 0.45)],
  impact: [tone("chip", 0, 0.12, 272, 100), grit(0, 0.087, 5800, 700, 0.82)],
  destroyed: [
    ...series("chip", [525, 375, 230, 121], 0.05, 0.12),
    grit(0.09, 0.18, 3800, 810, 0.68),
  ],
  eliminated: [
    ...series("chip", [440, 349, 220], 0.18, 0.45),
    tone("chip", 0.36, 0.57, 110, undefined, 0.49),
  ],
  victory: [
    ...series("chip", [392, 523, 659, 784, 1047], 0.155, 0.5),
    tone("chip", 0.62, 1.12, 523, undefined, 0.65),
    tone("chip", 0.62, 0.99, 659, undefined, 0.55),
    tone("chip", 0.62, 1.15, 262, undefined, 0.49),
  ],
  "beat-low": [drum(0, 0.165, 194, 52, 0.8)],
  "beat-bass": [tone("sin", 0, 0.28, 98, undefined, 1)],
  "beat-fifth": [tone("sin", 0, 0.24, 146.83, undefined, 0.9)],
  "beat-turn": [tone("sin", 0, 0.25, 87.31, undefined, 0.9)],
  "beat-click": [tone("chip", 0, 0.07, 1440, 980)],
};

/** 一层 → 波形。包络写成「起音 + 指数衰减 + 尾部收干」:短促,不拖尾。 */
const synthLayer = (layer: Layer, buffer: Float64Array, seed: number): void => {
  const { shape, at, length, from, to, amp } = layer;
  const start = Math.round(at * AUDIO_RATE);
  const size = Math.round(length * AUDIO_RATE);
  const ramp = Math.min(0.016, length * 0.12);
  const noise = noiseOf(seed);
  let phase = 0;
  let slow = 0;
  let fast = 0;
  for (let i = 0; i < size; i += 1) {
    const index = start + i;
    if (index < 0 || index >= buffer.length) break;
    const t = i / AUDIO_RATE;
    const p = i / size;
    const decay = shape === "grit" || shape === "thud" ? 3.7 : 2.3;
    const envelope = Math.min(1, t / ramp) * Math.exp(-p * decay) * Math.min(1, (1 - p) * 9);
    const target = (from + ((to ?? from) - from) * p) * (1 / AUDIO_RATE);
    phase += TAU * target;
    let value: number;
    if (shape === "grit" || shape === "thud" || shape === "air") {
      const sample = noise();
      const smoothSlow = 1 - Math.exp((-TAU * Math.max(1, to ?? from) * 5) / AUDIO_RATE);
      const smoothFast = 1 - Math.exp((-TAU * Math.max(1, from) * 5) / AUDIO_RATE);
      slow += (sample - slow) * Math.min(0.86, smoothSlow);
      fast += (sample - fast) * Math.min(0.94, smoothFast);
      value = shape === "thud" ? 2.4 * slow + 0.55 * Math.sin(phase) : (fast - slow) * 1.5;
    } else if (shape === "chip") {
      value =
        (Math.sin(phase) +
          0.4 * Math.sin(phase * 3) +
          0.21 * Math.sin(phase * 5) +
          0.1 * Math.sin(phase * 7)) *
        0.63;
    } else if (shape === "wood") {
      value =
        0.7 * Math.sin(phase) +
        0.25 * Math.sin(phase * 1.71) * Math.exp(-p * 4) +
        0.21 * Math.sin(phase * 2.43) * Math.exp(-p * 7);
    } else if (shape === "bell") {
      value =
        0.68 * Math.sin(phase) +
        0.3 * Math.sin(phase * 2.013) * Math.exp(-p * 3) +
        0.21 * Math.sin(phase * 3.97) * Math.exp(-p * 8);
    } else {
      value = Math.sin(phase);
    }
    buffer[index] = (buffer[index] ?? 0) + (amp ?? 1) * envelope * value;
  }
};

/** 一段声音(单声道)。峰值与 RMS 双限幅:短的响得清楚,长的不会盖住画面。 */
const clipOf = (layers: readonly Layer[], seed: number): Float64Array => {
  const longest = Math.max(...layers.map((layer) => layer.at + layer.length));
  const buffer = new Float64Array(Math.round((longest + 0.045) * AUDIO_RATE));
  layers.forEach((layer) => synthLayer(layer, buffer, seed));
  let peak = 0;
  let energy = 0;
  for (const value of buffer) {
    peak = Math.max(peak, Math.abs(value));
    energy += value * value;
  }
  const rms = Math.sqrt(energy / Math.max(1, buffer.length));
  const gain = peak === 0 ? 0 : Math.min(0.78 / peak, rms === 0 ? 1 : 0.3 / rms);
  for (let i = 0; i < buffer.length; i += 1) buffer[i] = (buffer[i] ?? 0) * gain;
  return buffer;
};

/**
 * 合成整条音轨。立体声交错 PCM。
 *
 * 声像按 `pan` 做**等功率**分配(±3dB 居中),所以左右声道加起来能量恒定:一个声音从哪边来
 * 只改变方向,不改变响度。收尾 `tanh` 软限幅:叠多了是圆一点的峰,不是硬削波的破音。
 */
/** 全部音色片段(单声道短波,各自独立合成一次)。每次渲染新合成,不跨渲染留存。 */
const clipsOf = (): ReadonlyMap<string, Float64Array> => {
  const clips = new Map<string, Float64Array>();
  let seed = 1;
  for (const [name, layers] of Object.entries(RECIPES)) {
    clips.set(name, clipOf(layers, (seed += 0x9e37)));
  }
  return clips;
};

export const renderAudio = (plan: AudioPlan, durationSec: number): Float32Array => {
  const clips = clipsOf();
  const frames = Math.max(1, Math.round(durationSec * AUDIO_RATE));
  const left = new Float64Array(frames);
  const right = new Float64Array(frames);
  for (const note of plan.notes) {
    const clip = clips.get(note.cue);
    if (clip === undefined) continue;
    const start = Math.round(note.time * AUDIO_RATE);
    const pan = Math.max(-1, Math.min(1, note.pan));
    const leftGain = note.gain * Math.sqrt(1 - pan);
    const rightGain = note.gain * Math.sqrt(1 + pan);
    for (let i = 0; i < clip.length; i += 1) {
      const index = start + i;
      if (index < 0) continue;
      if (index >= frames) break;
      const value = clip[i] ?? 0;
      left[index] = (left[index] ?? 0) + value * leftGain;
      right[index] = (right[index] ?? 0) + value * rightGain;
    }
  }
  // 母带留 ~5dB 余量:观战片是背景音,叠满时圆一点可以,顶到 0dB 就不行(手机外放会炸)。
  const out = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    out[i * 2] = Math.tanh((left[i] ?? 0) * 1.02) * 0.68;
    out[i * 2 + 1] = Math.tanh((right[i] ?? 0) * 1.02) * 0.68;
  }
  return out;
};

/**
 * 分块合成并写 WAV 文件:与 `wavOf(renderAudio(plan, durationSec))` **逐字节相同**,
 * 但中间缓冲只与块长有关,不随总时长涨。
 *
 * 全长版同时持有左右两条 Float64 累加器 + Float32 成品 + WAV 拷贝,
 * 488 秒时长约 375MB 起;分块版每块只建一对块级累加器,合成完立刻写盘丢弃。
 * 逐样本的累加顺序不变(notes 仍按时间序逐条加进同一个样本),软限幅仍在块内做完再量化,
 * 所以同一份输入两次落盘的字节与全长版一致——块边界只是「何时把这一段样本写出去」。
 *
 * `blockSec` 默认 1 秒(块缓冲约 0.5MB);测试可以传小值把块边界压到 clip 内部验证拼接。
 */
export const writeWavFile = (
  path: string,
  plan: AudioPlan,
  durationSec: number,
  blockSec = 1,
): void => {
  const clips = clipsOf();
  const frames = Math.max(1, Math.round(durationSec * AUDIO_RATE));
  const blockFrames = Math.max(1, Math.round(blockSec * AUDIO_RATE));
  const fd = openSync(path, "w");
  try {
    const header = Buffer.alloc(44);
    const dataBytes = frames * 2 * 2;
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(36 + dataBytes, 4);
    header.write("WAVE", 8, "ascii");
    header.write("fmt ", 12, "ascii");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(AUDIO_RATE, 24);
    header.writeUInt32LE(AUDIO_RATE * 2 * 2, 28);
    header.writeUInt16LE(2 * 2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(dataBytes, 40);
    writeSync(fd, header);

    const left = new Float64Array(blockFrames);
    const right = new Float64Array(blockFrames);
    const pcm = Buffer.alloc(blockFrames * 2 * 2);
    for (let blockStart = 0; blockStart < frames; blockStart += blockFrames) {
      const blockEnd = Math.min(frames, blockStart + blockFrames);
      const size = blockEnd - blockStart;
      left.fill(0);
      right.fill(0);
      for (const note of plan.notes) {
        const clip = clips.get(note.cue);
        if (clip === undefined) continue;
        const start = Math.round(note.time * AUDIO_RATE);
        const from = Math.max(0, blockStart - start);
        const to = Math.min(clip.length, blockEnd - start);
        if (to <= from) continue;
        const pan = Math.max(-1, Math.min(1, note.pan));
        const leftGain = note.gain * Math.sqrt(1 - pan);
        const rightGain = note.gain * Math.sqrt(1 + pan);
        for (let i = from; i < to; i += 1) {
          const at = start + i - blockStart;
          const value = clip[i] ?? 0;
          left[at] = (left[at] ?? 0) + value * leftGain;
          right[at] = (right[at] ?? 0) + value * rightGain;
        }
      }
      for (let i = 0; i < size; i += 1) {
        // 与全长版逐字节一致的关键一步:成品先经 Float32 舍入(wavOf 读到的就是
        // `renderAudio` 存进 Float32Array 的值),再钳位量化。跳过这一步会在整数量化
        // 边界上差 1 LSB。
        const l = Math.max(-1, Math.min(1, Math.fround(Math.tanh((left[i] ?? 0) * 1.02) * 0.68)));
        const r = Math.max(-1, Math.min(1, Math.fround(Math.tanh((right[i] ?? 0) * 1.02) * 0.68)));
        pcm.writeInt16LE(Math.round(l * 32767), i * 4);
        pcm.writeInt16LE(Math.round(r * 32767), i * 4 + 2);
      }
      writeSync(fd, pcm.subarray(0, size * 4));
    }
  } finally {
    closeSync(fd);
  }
};

/** 立体声交错 PCM → 16 bit WAV 字节。 */
export const wavOf = (samples: Float32Array): Buffer => {
  const channels = 2;
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0));
    data.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(AUDIO_RATE, 24);
  header.writeUInt32LE(AUDIO_RATE * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
};
