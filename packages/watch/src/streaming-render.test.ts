/**
 * 流式渲染与全量版的等价性:同一份回放,逐帧描述符、行进、动效、音频字节与帧表输出
 * 必须与旧的全量计划逐项相同——分块只是换了内存形状,不换画面语义。
 *
 * 「旧实现」在这里就是仍保留的全量函数(`framesOf`/`withOpening`/`motionPlanOf`/
 * `planFx`/`renderAudio`+`wavOf`/`renderManifestOf`),充当 oracle 对拍。任何一边改了
 * 判据,对拍立刻红,而不是等长局渲染完才发现画面漂了。
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { MapDefinition, ReplayTickLine } from "@model-war/replay";

import { audioPlanOf, renderAudio, wavOf, writeWavFile, type AudioPlan } from "./battle-audio.js";
import { cellCenter } from "./battlefield.js";
import { cuesOf, fxStreamOf, planFx, statesOf, tickStateProviderOf } from "./battle-fx.js";
import { createSurface, encodePng, paintFrame, type Paint } from "./draw.js";
import { filmMotionOf, fxPlanOf, fxStreamPlanOf } from "./battle-fx-layer.js";
import { loadPack } from "./pixel-assets.js";
import { frameManifestOf, renderManifestOf, writeRenderManifestFile } from "./manifest.js";
import { motionPlanOf, motionStreamPlanOf, type MotionPlan } from "./motion.js";
import { RENDER_CHUNK_FRAMES, renderWatchVideo } from "./render.js";
import type { SeatView } from "./replay-frame.js";
import { combatPlanOf } from "./watch-screen.js";
import {
  FPS,
  framesOf,
  OPENING_FRAMES,
  outputFrameAt,
  outputFramesOf,
  pickedTicksOf,
  RESULT_FRAMES,
  totalFramesOf,
  withOpening,
  type TimelineFrame,
} from "./timeline.js";

const tick = (
  at: number,
  units: ReplayTickLine["units"],
  extra: Partial<ReplayTickLine> = {},
): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: [0, 1, 2, 3].map((seat) => ({
    index: seat as 0 | 1 | 2 | 3,
    resources: 10,
    alive: true,
    exceptionTicks: 0,
  })),
  units,
  sites: [],
  events: [],
  stateHash: "0".repeat(64),
  ...extra,
});

const unit = (
  id: number,
  x: number,
  y: number,
  extra: Partial<ReplayTickLine["units"][number]> = {},
): ReplayTickLine["units"][number] => ({
  id,
  owner: 0,
  type: "worker",
  x,
  y,
  hp: 12,
  carrying: 0,
  ...extra,
});

/** 旧路径的整条帧序列:开场 + 战斗 + 结算停留(与改造前 `renderNow` 的拼法逐字一致)。 */
const oldSequence = (
  ticks: readonly ReplayTickLine[],
  mode: "even" | "skip",
  speed: number,
  hasResult: boolean,
): readonly TimelineFrame[] => {
  const staged = withOpening(framesOf(ticks, mode, speed));
  if (!hasResult) return staged;
  const last = staged.at(-1)!;
  return [
    ...staged,
    ...Array.from({ length: RESULT_FRAMES }, (_, offset): TimelineFrame => ({
      index: staged.length + offset,
      timeSec: (staged.length + offset) / FPS,
      tick: last.tick,
      stage: "result",
      hold: true,
    })),
  ];
};

const normalized = (frames: readonly TimelineFrame[]) =>
  frames.map((frame) => ({
    index: frame.index,
    tick: frame.tick.tick,
    timeSec: frame.timeSec,
    stage: frame.stage ?? "battle",
    hold: frame.hold ?? false,
    veil: frame.veil,
    showcase: frame.showcase,
  }));

describe("outputFrameAt/outputFramesOf 与旧帧序列逐帧等价", () => {
  const base = Array.from({ length: 60 }, (_, at) => at).map((at) =>
    tick(at, [unit(1, 10 + at, 9)]),
  );
  // tick 1 与 tick 0 三表全同(skip 判据),tick 2 起资源变化。
  const withDupes = base.map((row, at) =>
    at >= 2
      ? {
          ...row,
          players: row.players.map((player) => ({ ...player, resources: 10 + at })),
        }
      : row,
  );

  it.each([
    ["even", 1, true],
    ["even", 6, true],
    ["even", 12, false],
    ["skip", 6, true],
    ["skip", 12, true],
  ] as const)("mode=%s speed=%s hasResult=%s", (mode, speed, hasResult) => {
    const picked = pickedTicksOf(withDupes, mode);
    const streamed = [...outputFramesOf(picked, speed, hasResult)];
    expect(normalized(streamed)).toEqual(
      normalized(oldSequence(withDupes, mode, speed, hasResult)),
    );
    expect(streamed).toHaveLength(
      totalFramesOf({ pickedCount: picked.length, tickFrames: speed, hasResult }),
    );
    // 逐帧号取样与迭代器一致,且越界是 undefined 不是错位帧。
    for (const index of [0, OPENING_FRAMES - 1, OPENING_FRAMES, streamed.length - 1]) {
      expect(outputFrameAt(index, picked, speed, hasResult)).toEqual(streamed[index]);
    }
    expect(outputFrameAt(streamed.length, picked, speed, hasResult)).toBeUndefined();
  });

  it("chunk 边界处帧号/tick/时间连续,没有重复或漏帧", () => {
    const picked = pickedTicksOf(base, "even");
    const total = totalFramesOf({ pickedCount: picked.length, tickFrames: 12, hasResult: true });
    expect(total).toBeGreaterThan(RENDER_CHUNK_FRAMES + 1);
    for (const at of [RENDER_CHUNK_FRAMES - 1, RENDER_CHUNK_FRAMES, RENDER_CHUNK_FRAMES + 1]) {
      const frame = outputFrameAt(at, picked, 12, true)!;
      expect(frame.index).toBe(at);
      expect(frame.timeSec).toBeCloseTo(at / FPS, 9);
    }
    const before = outputFrameAt(RENDER_CHUNK_FRAMES - 1, picked, 12, true)!;
    const after = outputFrameAt(RENDER_CHUNK_FRAMES, picked, 12, true)!;
    expect(after.index).toBe(before.index + 1);
    // 同处在战斗段:相邻两帧要么同 tick(倍速停留),要么下一 tick,不许倒退或跳号。
    expect(after.tick.tick).toBeGreaterThanOrEqual(before.tick.tick);
  });
});

describe("motionStreamPlanOf 与全量版逐帧对拍", () => {
  const ticks = [
    tick(0, [unit(1, 5, 5), unit(2, 8, 8, { type: "cavalry" }), unit(3, 3, 3)]),
    tick(1, [unit(1, 6, 5), unit(2, 10, 8, { type: "cavalry" }), unit(3, 3, 3)]),
    // 带货变化:1 号本 tick anchored;2 号越速上限?仍在 cavalry.speed=2 内。
    tick(2, [
      unit(1, 7, 5, { carrying: 4 }),
      unit(2, 12, 8, { type: "cavalry" }),
      unit(3, 4, 3),
      unit(4, 9, 9),
    ]),
    // 受击:1 号 anchored;3 号停下后朝向要被记住。
    tick(3, [
      unit(1, 8, 5, { carrying: 4, hp: 9 }),
      unit(2, 12, 8, { type: "cavalry" }),
      unit(3, 4, 3),
      unit(4, 9, 9),
    ]),
    tick(4, [
      unit(1, 9, 5, { carrying: 4, hp: 9 }),
      unit(2, 13, 8, { type: "cavalry" }),
      unit(3, 4, 3),
      unit(4, 10, 9),
    ]),
  ];
  const cellOf = (x: number, y: number): readonly [number, number] => [x * 10, y * 10];
  const speedOf = (type: string): number => (type === "cavalry" ? 2 : 1);

  it.each([2, 6])("speed=%s:每一帧的位移/相位/朝向都相同", (speed) => {
    const frames = oldSequence(ticks, "even", speed, true);
    const full = motionPlanOf({ frames, cellOf, speed, speedOf });
    const streamed = motionStreamPlanOf({ picked: ticks, tickFrames: speed, cellOf, speedOf });
    for (let index = 0; index < frames.length; index += 1) {
      const a = full.frameOf(index);
      const b = streamed.frameOf(index);
      expect(
        b === undefined ? undefined : [...b.entries()].sort((left, right) => left[0] - right[0]),
        `frame ${index}`,
      ).toEqual(
        a === undefined ? undefined : [...a.entries()].sort((left, right) => left[0] - right[0]),
      );
      const fa = full.facingOf(index);
      const fb = streamed.facingOf(index);
      expect(
        fb === undefined ? undefined : [...fb.entries()].sort((left, right) => left[0] - right[0]),
        `facing ${index}`,
      ).toEqual(
        fa === undefined ? undefined : [...fa.entries()].sort((left, right) => left[0] - right[0]),
      );
    }
  });
});

describe("fxStreamOf 与 planFx 逐帧对拍(含状态提供器)", () => {
  const sites = [
    {
      id: 0,
      kind: "base" as const,
      x: 0,
      y: 0,
      owner: 0,
      progressOwner: -1,
      progress: 0,
      producing: null,
    },
    {
      id: 5,
      kind: "resource" as const,
      x: 3,
      y: 1,
      owner: -1,
      progressOwner: -1,
      progress: 0,
      producing: null,
    },
  ];
  const ticks = [
    tick(0, [unit(1, 2, 1), unit(2, 2, 2, { owner: 1, type: "melee" })], { sites }),
    tick(1, [unit(1, 2, 1, { carrying: 3 }), unit(2, 2, 2, { owner: 1, type: "melee", hp: 9 })], {
      sites: sites.map((site) =>
        site.id === 5 ? { ...site, remaining: 9, progress: 5, progressOwner: 0 } : site,
      ),
      events: [],
    }),
    tick(2, [unit(1, 2, 1)], {
      sites: sites.map((site) =>
        site.id === 5 ? { ...site, remaining: 9, owner: 0, progress: 0 } : site,
      ),
      events: [{ kind: "unit-destroyed" as const, subjectId: 2 }],
    }),
    tick(3, [unit(1, 1, 1)], {
      sites: sites.map((site) => (site.id === 5 ? { ...site, owner: 0 } : site)),
      events: [{ kind: "site-captured" as const, subjectId: 5 }],
    }),
  ];
  const project = ([x, y]: readonly [number, number]) => ({ x: x * 10, y: y * 10 });
  const colors = new Map([
    [0, "#f00"],
    [1, "#00f"],
  ]);
  const speed = 6;

  it("状态提供器逐 tick 给出与 statesOf 相同的状态", () => {
    const full = statesOf(ticks, project, colors);
    const provider = tickStateProviderOf(ticks, project, colors);
    for (const row of ticks) {
      const got = provider.stateAt(row.tick);
      const want = full.get(row.tick)!;
      expect([...got!.workers.entries()].sort((left, right) => left[0] - right[0])).toEqual(
        [...want.workers.entries()].sort((left, right) => left[0] - right[0]),
      );
      expect(got!.capture).toEqual(want.capture);
      expect(got!.recent).toEqual(want.recent);
    }
  });

  it("每一帧的动效条目、血条年龄与农民姿态都相同", () => {
    const picked = [...ticks];
    const frames = oldSequence(ticks, "even", speed, true);
    const cues = cuesOf(ticks, project, colors);
    const full = planFx(frames, cues, statesOf(ticks, project, colors));
    const firstFrame = new Map(picked.map((row, at) => [row.tick, OPENING_FRAMES + at * speed]));
    const streamed = fxStreamOf({
      cues,
      states: tickStateProviderOf(ticks, project, colors),
      frameAt: (index) => outputFrameAt(index, picked, speed, true),
      firstFrameOf: (at) => firstFrame.get(at),
    });
    for (let index = 0; index < frames.length; index += 1) {
      const want = full.get(index)!;
      const got = streamed(index)!;
      expect(got.active, `active ${index}`).toEqual(want.active);
      expect(got.capture, `capture ${index}`).toEqual(want.capture);
      expect(got.damage, `damage ${index}`).toEqual(want.damage);
      expect(got.since, `since ${index}`).toEqual(want.since);
      expect(
        [...got.workers.entries()].sort((left, right) => left[0] - right[0]),
        `workers ${index}`,
      ).toEqual([...want.workers.entries()].sort((left, right) => left[0] - right[0]));
    }
  });
});

describe("combatPlanOf 的 K/D 从 tick 0 累计(不随分块重置)", () => {
  it("唯一候选的击杀在发生 tick 入账,之后每 tick 读到同一累计值", () => {
    const attacker = unit(1, 5, 5, { owner: 0, type: "melee" });
    const victim = unit(2, 5, 6, { owner: 1, type: "melee" });
    const rows = [
      tick(0, [attacker, victim]),
      tick(1, [attacker], { events: [{ kind: "unit-destroyed" as const, subjectId: 2 }] }),
      tick(2, [attacker]),
      tick(3, [attacker]),
    ];
    const plan = combatPlanOf({
      ticks: rows,
      rangeOf: () => 1,
      speedOf: () => 1,
      damageOf: () => 1,
    });
    expect(plan.recordOf(0, 0)).toEqual([0, 0]);
    expect(plan.recordOf(1, 0)).toEqual([1, 0]);
    expect(plan.recordOf(1, 1)).toEqual([0, 1]);
    expect(plan.recordOf(3, 0)).toEqual([1, 0]);
    expect(plan.recordOf(3, 1)).toEqual([0, 1]);
  });
});

describe("writeWavFile 与 renderAudio+wavOf 逐字节相同", () => {
  const plan: AudioPlan = {
    notes: [
      { cue: "opening", time: 0, gain: 0.71, pan: 0 },
      { cue: "impact", time: 0.045, gain: 0.49, pan: -0.4 },
      { cue: "gather", time: 0.13, gain: 0.27, pan: 0.3 },
      { cue: "victory", time: 0.3, gain: 0.84, pan: 0 },
      { cue: "beat-low", time: 0.42, gain: 0.36, pan: 0 },
    ],
    grooves: [],
  };
  // 经 audioPlanOf 拿一份真实策略产物再混一段手排的,两种来源都要对齐。
  const shaped = audioPlanOf({
    cues: [],
    tickTime: new Map(),
    openingAt: 0,
    durationSec: 0.5,
  });

  let scratch = "";
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "watch-stream-"));
  });
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it.each([
    ["手排 notes", plan],
    ["audioPlanOf 产物", shaped],
  ])("%s 在块边界横跨 clip 时字节仍一致", (_name, audioPlan) => {
    const path = join(scratch, `out-${_name}.wav`);
    // 0.07s 的块边界落在 victory 长 clip 内部,接缝处不得截断或重样。
    writeWavFile(path, audioPlan, 0.5, 0.07);
    expect(readFileSync(path)).toEqual(wavOf(renderAudio(audioPlan, 0.5)));
  });
});

describe("writeRenderManifestFile 与 renderManifestOf 逐字节相同", () => {
  const seats: readonly SeatView[] = [
    { seat: 0, model: "alpha", color: "#e74c3c" },
    { seat: 1, model: "beta", color: "#3498db" },
  ];
  const rows = [
    tick(0, [unit(1, 1, 1)]),
    tick(1, [unit(1, 2, 1)], { events: [{ kind: "first-contact" as const, subjectId: 1 }] }),
  ];
  const result = {
    type: "result" as const,
    rankings: [1, 2],
    reason: "shortcut" as const,
    territoryScores: [3, 0],
  };

  it("有 result 与 clashes 时整份帧表一致", () => {
    const path = join(tmpdir(), `watch-manifest-${process.pid}.json`);
    try {
      writeRenderManifestFile(path, {
        replay: "x.jsonl",
        map: "fortress-core",
        mapHash: "a".repeat(64),
        mode: "even",
        frames: outputFramesOf(rows, 6, true),
        frameCount: rows.length * 6 + OPENING_FRAMES + RESULT_FRAMES,
        seats,
        result,
        clashes: [],
      });
      const streamedText = readFileSync(path, "utf8");
      const fullText = `${JSON.stringify(
        renderManifestOf({
          replay: "x.jsonl",
          map: "fortress-core",
          mapHash: "a".repeat(64),
          mode: "even",
          frames: oldSequence(rows, "even", 6, true),
          seats,
          result,
          clashes: [],
        }),
        null,
        2,
      )}\n`;
      expect(streamedText).toBe(fullText);
      // 单帧构造与全量版的同一行是同一个函数,形状不会分叉。
      const solo: TimelineFrame = { index: 0, tick: rows[0]!, timeSec: 0 };
      expect(frameManifestOf(solo, seats)).toEqual(
        renderManifestOf({
          replay: "x.jsonl",
          map: "m",
          mapHash: "h",
          mode: "even",
          frames: [solo],
          seats,
        }).manifest[0],
      );
    } finally {
      rmSync(path, { force: true });
    }
  });
});

describe("流式计划喂出的像素与全量计划逐字节相同", () => {
  const MAP: MapDefinition = {
    name: "probe",
    size: 6,
    rulesetMin: "v1",
    terrain: ["......", "..#...", "......", "......", "......", "......"],
    sites: [
      { id: 0, kind: "base", x: 1, y: 1, initialOwner: 0 },
      { id: 1, kind: "base", x: 4, y: 4, initialOwner: 1 },
      { id: 2, kind: "resource", x: 3, y: 2, initialOwner: null },
    ],
    spawnUnits: [],
    variantSlots: [],
  };
  const SEATS: readonly SeatView[] = [
    { seat: 0, model: "alpha", color: "#e74c3c" },
    { seat: 1, model: "beta", color: "#3498db" },
    { seat: 2, model: "gamma", color: "#2ecc71" },
    { seat: 3, model: "delta", color: "#f1c40f" },
  ];
  const speed = 6;
  const rows: readonly ReplayTickLine[] = Array.from({ length: 55 }, (_, at) =>
    tick(
      at,
      [
        unit(1, 1 + (at % 4), 2, { carrying: (at % 3) * 2 }),
        unit(2, 4 - (at % 3), 3, { owner: 1, type: "melee", hp: at < 10 ? 12 : 9 }),
      ],
      {
        sites: [
          {
            id: 2,
            kind: "resource",
            x: 3,
            y: 2,
            owner: at >= 30 ? 1 : -1,
            progressOwner: at >= 28 && at < 30 ? 1 : -1,
            progress: at >= 28 && at < 30 ? 5 : 0,
            producing: null,
            remaining: Math.max(0, 20 - at),
          },
        ],
        events: at === 30 ? [{ kind: "site-captured" as const, subjectId: 2 }] : [],
      },
    ),
  );

  const paintWith = (
    fx: ReturnType<typeof fxPlanOf>,
    motion: MotionPlan,
    surface: ReturnType<typeof createSurface>,
    frame: TimelineFrame,
    frameCount: number,
  ): Buffer => {
    const planned = motion.frameOf(frame.index);
    const still = motion.facingOf(frame.index);
    const film = filmMotionOf(planned);
    const paint: Paint = {
      view: { index: frame.index, timeSec: frame.timeSec, tick: frame.tick, seats: SEATS },
      frameCount,
      result: undefined,
      maxHpOf: (type) => (type === "melee" ? 12 : 2),
      captureTicks: 10,
      stage: frame.stage ?? "battle",
      ...(frame.veil === undefined ? {} : { veil: frame.veil }),
      ...(frame.showcase === undefined ? {} : { showcase: frame.showcase }),
      fx,
      skipWorkers: true,
      ...(planned === undefined ? {} : { motion: planned }),
      ...(film === undefined ? {} : { fxMotion: film }),
      ...(still === undefined ? {} : { facing: still }),
    };
    paintFrame(surface, paint, "even", "probe.jsonl");
    return encodePng(surface);
  };

  it("开场/战斗中段/chunk 边界两侧的采样帧 PNG 逐字节相同", { timeout: 600_000 }, () => {
    const pack = loadPack();
    const colors = new Map(SEATS.map((seat) => [seat.seat, seat.color]));
    const frames = oldSequence(rows, "even", speed, false);
    const sampled = new Set([0, OPENING_FRAMES - 1, OPENING_FRAMES, 200, 299, 300, 301]);
    const renderAll = (stream: boolean): Map<number, Buffer> => {
      const surface = createSurface(MAP, SEATS, pack);
      const cellOf = (x: number, y: number) => cellCenter(surface, x, y);
      const fx = stream
        ? fxStreamPlanOf({
            picked: rows,
            tickFrames: speed,
            hasResult: false,
            ticks: rows,
            map: MAP,
            pack,
            colors,
            cellOf,
          })
        : fxPlanOf({ frames, ticks: rows, map: MAP, pack, colors, cellOf });
      const motion = stream
        ? motionStreamPlanOf({ picked: rows, tickFrames: speed, cellOf, speedOf: () => 1 })
        : motionPlanOf({ frames, cellOf, speed, speedOf: () => 1 });
      const out = new Map<number, Buffer>();
      for (const frame of frames) {
        if (frame.index > 301) break;
        const png = paintWith(fx, motion, surface, frame, frames.length);
        if (sampled.has(frame.index)) out.set(frame.index, png);
      }
      return out;
    };
    const full = renderAll(false);
    const streamed = renderAll(true);
    for (const index of sampled) {
      expect(streamed.get(index)?.equals(full.get(index)!), `frame ${index}`).toBe(true);
    }
  });
});

describe("ffmpeg 管道失败时不留下冒充成功的半成品", () => {
  let scratch = "";
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "watch-fake-ffmpeg-"));
  });
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  const replayWith = (): string => {
    const meta = {
      type: "meta",
      schemaVersion: 1,
      ruleset: "v2",
      quickjsWasiVersion: "3.6.2",
      sandboxRuntimeHash: "a".repeat(64),
      wasiClock: "1",
      wasiRandomFill: "00",
      wasiTimezoneOffset: "0",
      timezoneOffset: "+00:00",
      mapHash: "0".repeat(64),
      seed: 1,
      players: [0, 1, 2, 3].map((seat) => ({
        model: `m${String(seat)}`,
        archiveRef: `archive/m${String(seat)}/r1`,
        seat,
      })),
      runner: "quickjs",
    };
    const body = tick(0, [unit(1, 10, 9)]);
    const path = join(scratch, "tiny.jsonl");
    writeFileSync(path, `${[meta, body].map((line) => JSON.stringify(line)).join("\n")}\n`);
    return path;
  };

  it("假 ffmpeg 立刻退出:处理器返回内部错且不留 mp4/manifest", async () => {
    // 用真地图的 hash 才能走到编码器那一步;这里直接借 render.test 的口径:
    // 地图对不上会在编码前以退出码 1 拒,所以本条必须能装出合法回放——
    // 于是改走真地图文件算 hash(与 render.test 同源)。
    const { createHash } = await import("node:crypto");
    const repoRoot = join(import.meta.dirname, "../../..");
    const hash = createHash("sha256")
      .update(readFileSync(join(repoRoot, "maps", "fortress-core.json")))
      .digest("hex");
    const replay = replayWith().replace("", "");
    const lines = readFileSync(replay, "utf8").split("\n");
    const meta = JSON.parse(lines[0]!) as { mapHash: string };
    meta.mapHash = hash;
    lines[0] = JSON.stringify(meta);
    writeFileSync(replay, lines.join("\n"));

    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, "ffmpeg");
    writeFileSync(fake, "#!/bin/sh\necho fake-boom >&2\nexit 3\n");
    chmodSync(fake, 0o755);

    const output = join(scratch, "nope.mp4");
    const originalPath = process.env["PATH"];
    const originalWrite = process.stderr.write.bind(process.stderr);
    const errChunks: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      errChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    process.env["PATH"] = bin;
    try {
      const code = await renderWatchVideo([replay, "-o", output, "--speed", "1", "--no-audio"]);
      expect(code).toBe(4);
      expect(errChunks.join("")).toContain("内部错");
      expect(existsSync(output)).toBe(false);
      expect(existsSync(join(scratch, "nope.frames.manifest.json"))).toBe(false);
    } finally {
      process.env["PATH"] = originalPath;
      process.stderr.write = originalWrite;
    }
  });
});
