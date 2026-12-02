/**
 * `renderWatchVideo`:`modelwar render` 的处理器。
 *
 * 断言打的是**处理器的外部可观察行为**:退出码、stderr 的一句、落盘产物(mp4 + 帧元数据)。
 * 底板用的是**真 ffmpeg**——那一格是本票唯一的验收点(「对真实回放跑一遍得到可播放 mp4」),
 * 换掉它这条用例就不再生效。缺 `ffmpeg` 的机器上按条件跳过并说明理由(与仓库既例同款),
 * 不静默变绿。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import type { ReplayLine } from "@model-war/replay";

import { renderWatchVideo } from "./render.js";
import { OPENING_FRAMES } from "./timeline.js";

const repoRoot = join(import.meta.dirname, "../../..");
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;

let scratch = "";
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "watch-render-"));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** 真地图的 mapHash 由文件字节算出:手抄一份就是第二真源。 */
const hashOfMap = (): string =>
  createHash("sha256")
    .update(readFileSync(join(repoRoot, "maps", "fortress-core.json")))
    .digest("hex");

/**
 * 一份**形状合法**的两 tick 回放:座位、单位、点位、终局都有。
 *
 * 用合成回放而不是真 `runs/` 产物:那一批不入库(gitignored),依赖它的用例在干净克隆里
 * 会静默 skip——而这条用例要证的是处理器本身。
 */
const linesOf = (options: { mapHash?: string } = {}): readonly ReplayLine[] => [
  {
    type: "meta",
    schemaVersion: 1,
    ruleset: "v2",
    quickjsWasiVersion: "3.6.2",
    sandboxRuntimeHash: "a".repeat(64),
    wasiClock: "1",
    wasiRandomFill: "00",
    wasiTimezoneOffset: "0",
    timezoneOffset: "+00:00",
    mapHash: options.mapHash ?? hashOfMap(),
    seed: 1,
    players: [
      { model: "alpha", archiveRef: "archive/alpha/r1", seat: 0 },
      { model: "beta", archiveRef: "archive/beta/r1", seat: 1 },
      { model: "gamma", archiveRef: "archive/gamma/r1", seat: 2 },
      { model: "delta", archiveRef: "archive/delta/r1", seat: 3 },
    ],
    runner: "quickjs",
  },
  {
    type: "tick",
    tick: 0,
    players: [0, 1, 2, 3].map((seat) => ({
      index: seat as 0 | 1 | 2 | 3,
      resources: 16,
      alive: true,
      exceptionTicks: 0,
    })),
    units: [{ id: 1, owner: 0, type: "worker", x: 10, y: 9, hp: 2, carrying: 0 }],
    sites: [
      {
        id: 0,
        kind: "base",
        x: 10,
        y: 10,
        owner: 0,
        progressOwner: -1,
        progress: 0,
        producing: null,
      },
    ],
    events: [],
    stateHash: "c".repeat(64),
  },
  {
    type: "tick",
    tick: 1,
    players: [0, 1, 2, 3].map((seat) => ({
      index: seat as 0 | 1 | 2 | 3,
      resources: 16,
      alive: true,
      exceptionTicks: 0,
    })),
    units: [{ id: 1, owner: 0, type: "worker", x: 11, y: 9, hp: 2, carrying: 0 }],
    sites: [
      {
        id: 0,
        kind: "base",
        x: 10,
        y: 10,
        owner: 0,
        progressOwner: -1,
        progress: 0,
        producing: null,
      },
    ],
    events: [{ kind: "first-contact", subjectId: 1 }],
    stateHash: "d".repeat(64),
  },
  {
    type: "result",
    rankings: [1, 2, 3, 4],
    reason: "shortcut",
    territoryScores: [12, 0, 0, 0],
  },
];

const writeReplay = (
  name: string,
  options: { mapHash?: string; unfinished?: boolean } = {},
): string => {
  const path = join(scratch, name);
  writeFileSync(
    path,
    `${linesOf(options)
      .filter((line) => !options.unfinished || line.type !== "result")
      .map((line) => JSON.stringify(line))
      .join("\n")}\n`,
  );
  return path;
};

const capture = async (args: readonly string[]): Promise<{ code: number; stderr: string }> => {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await renderWatchVideo(args);
    return { code, stderr: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
};

it("缺参:退出码 1 并打用法", async () => {
  const outcome = await capture([]);
  expect(outcome.code).toBe(1);
  expect(outcome.stderr).toContain("modelwar render <replay.jsonl> -o");
});

it("--mode 只认 even|skip", async () => {
  const replay = writeReplay("mode.jsonl");
  const outcome = await capture([replay, "-o", join(scratch, "x.mp4"), "--mode", "fast"]);
  expect(outcome.code).toBe(1);
  expect(outcome.stderr).toContain("even|skip");
});

it("--speed 只认正数,零/负数/非数一律用法错", async () => {
  // 静默退回默认值会让 `--speed 0` 出一段与预期完全不同的片子且毫无提示,所以这里必须拒。
  const replay = writeReplay("speed.jsonl");
  for (const speed of ["0", "-2", "abc"]) {
    const outcome = await capture([replay, "-o", join(scratch, "s.mp4"), "--speed", speed]);
    expect(outcome.code, `--speed ${speed} 应被拒`).toBe(1);
    expect(outcome.stderr).toContain("--speed");
  }
});

it.skipIf(!hasFfmpeg)(
  "--speed 不改选帧、只改每 tick 停几帧:帧数按时速放大,时长按倍数变长",
  { timeout: 900_000 },
  async () => {
    const replay = writeReplay("speed-run.jsonl");
    const slow = await capture([replay, "-o", join(scratch, "slow.mp4"), "--speed", "6"]);
    const fast = await capture([replay, "-o", join(scratch, "fast.mp4"), "--speed", "1"]);
    expect(slow.code).toBe(0);
    expect(fast.code).toBe(0);
    const read = (name: string) =>
      JSON.parse(readFileSync(join(scratch, `${name}.frames.manifest.json`), "utf8")) as {
        frames: number;
        manifest: readonly { tick: number; timeSec: number }[];
      };
    const a = read("slow");
    const b = read("fast");
    // 慢放不改变 tick 序列:同一批 tick,只是每条多停几帧。
    const distinct = (m: readonly { tick: number }[]) => [...new Set(m.map((f) => f.tick))];
    expect(distinct(a.manifest)).toEqual(distinct(b.manifest));
    // 帧数 = 开场(固定 5 秒)+ 选中 tick 数 × 倍速 + 结算停留(固定 3 秒)。
    // 开场与停留都不随倍速变,所以只能各自减掉、拿中间那段比,不能拿总数直接乘。
    const ticks = distinct(b.manifest).length;
    const hold = 3 * 30;
    expect(b.frames).toBe(OPENING_FRAMES + ticks + hold);
    expect(a.frames).toBe(OPENING_FRAMES + ticks * 6 + hold);
    // 时间轴仍由帧号推,没有第二套坐标。
    expect(a.manifest.at(-1)!.timeSec).toBeCloseTo((a.frames - 1) / 30, 6);
  },
);

it("--audio 与 --no-audio 不能同时给:否则「以为关掉了」和「以为打开了」都无从判断", async () => {
  const replay = writeReplay("both-audio.jsonl");
  const outcome = await capture([replay, "-o", join(scratch, "x.mp4"), "--audio", "--no-audio"]);
  expect(outcome.code).toBe(1);
  expect(outcome.stderr).toContain("--no-audio");
});

it("地图对不上:退出码 1 并点名 mapHash(不降级出一支没有地形的片子)", async () => {
  const replay = writeReplay("nomap.jsonl", { mapHash: "0".repeat(64) });
  const outcome = await capture([replay, "-o", join(scratch, "nomap.mp4")]);
  expect(outcome.code).toBe(1);
  expect(outcome.stderr).toContain("0".repeat(64));
});

// 这两条要真编码 150 帧开场 + 战斗帧。单跑约 8s,但 `check` 会并发跑 4 路探针:
// 同一份渲染在旁边几路抢 CPU 时能到 3 分钟以上。
// 给超时不是为了放宽判据——断言仍然全部生效,只是不把「等待」判成「失败」。
it.skipIf(!hasFfmpeg)(
  "真跑一局:落 mp4 与帧元数据,元数据与成片同源",
  { timeout: 900_000 },
  async () => {
    const replay = writeReplay("ok.jsonl");
    const output = join(scratch, "ok.mp4");
    // 显式 `--speed 1`:这条断言的是帧序与事实,不是播放速度。速度另有断言(见下一条)。
    const outcome = await capture([replay, "-o", output, "--mode", "skip", "--speed", "1"]);
    expect(outcome.code).toBe(0);
    expect(existsSync(output)).toBe(true);

    // 元数据与视频同名:一个目录里渲染多局时互不覆盖(固定名会静默盖掉上一局)。
    const manifestPath = join(scratch, "ok.frames.manifest.json");
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      fps: number;
      frames: number;
      map: string;
      manifest: readonly {
        tick: number;
        stage: "opening" | "battle";
        timeSec: number;
        events: unknown[];
      }[];
    };
    expect(manifest.map).toBe("fortress-core");
    expect(manifest.fps).toBe(30);
    // 开场五秒 + 两个回放帧 + 结算停留三秒。
    expect(manifest.frames).toBe(OPENING_FRAMES + 2 + 3 * manifest.fps);
    expect(manifest.manifest).toHaveLength(manifest.frames);
    // 开场段只亮相，不是第 0 回合的战况：事件为空、stage 明确。
    expect(manifest.manifest.slice(0, OPENING_FRAMES).every((f) => f.stage === "opening")).toBe(
      true,
    );
    expect(manifest.manifest.slice(0, OPENING_FRAMES).every((f) => f.events.length === 0)).toBe(
      true,
    );
    const battle = manifest.manifest.slice(OPENING_FRAMES);
    expect(battle.slice(0, 2).map((frame) => frame.tick)).toEqual([0, 1]);
    expect(battle[1]!.timeSec).toBeCloseTo((OPENING_FRAMES + 1) / 30, 6);
    expect(battle[1]!.events).toEqual([{ kind: "first-contact", subjectId: 1 }]);
    expect(battle.slice(2).every((frame) => frame.tick === 1 && frame.events.length === 0)).toBe(
      true,
    );
    expect(manifest.manifest.at(-1)?.timeSec).toBeCloseTo((manifest.frames - 1) / manifest.fps, 6);
  },
);

it.skipIf(!hasFfmpeg)(
  "默认带音轨:成片有 aac 轨,且时长与帧元数据同源",
  { timeout: 900_000 },
  async () => {
    // 早期版本在编码时额外用 `tpad` 克隆一截结算帧,于是成片比 manifest 长 3 秒、打印时长也短
    // 3 秒;音轨一旦按 manifest 对齐就会在尾部被截。这条同时钉住「只有一个真源」。
    const replay = writeReplay("audio.jsonl");
    const output = join(scratch, "audio.mp4");
    const outcome = await capture([replay, "-o", output, "--mode", "skip", "--speed", "1"]);
    expect(outcome.code).toBe(0);
    const manifest = JSON.parse(
      readFileSync(join(scratch, "audio.frames.manifest.json"), "utf8"),
    ) as {
      frames: number;
      fps: number;
    };
    const probe = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type",
        "-show_entries",
        "format=duration",
        "-of",
        "json",
        output,
      ],
      { encoding: "utf8" },
    );
    const info = JSON.parse(probe.stdout) as {
      streams: readonly { readonly codec_type: string }[];
      format: { readonly duration: string };
    };
    expect(info.streams.map((stream) => stream.codec_type)).toEqual(["video", "audio"]);
    // 成片时长就是帧数 / 帧率,不多不少。
    expect(Number(info.format.duration)).toBeCloseTo(manifest.frames / manifest.fps, 1);
  },
);

it.skipIf(!hasFfmpeg)(
  "--no-audio 出一条没有音轨的片子,其余不变",
  { timeout: 900_000 },
  async () => {
    const replay = writeReplay("silent.jsonl");
    const output = join(scratch, "silent.mp4");
    expect((await capture([replay, "-o", output, "--speed", "1", "--no-audio"])).code).toBe(0);
    const probe = spawnSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", output],
      { encoding: "utf8" },
    );
    expect(probe.stdout.split("\n").filter((line) => line.trim() !== "")).toEqual(["video"]);
  },
);

it.skipIf(!hasFfmpeg)(
  "同目录渲染两局:两份帧元数据各自留存,后一局不覆盖前一局",
  { timeout: 900_000 },
  async () => {
    // 元数据只在编码成功之后才写(编码失败不该留下「这场跑过了」的痕迹),所以这条也走真跑路径,
    // 缺 ffmpeg 时与上一条同一条件跳过。
    const replay = writeReplay("two.jsonl", { unfinished: true });
    const first = await capture([
      replay,
      "-o",
      join(scratch, "a.mp4"),
      "--mode",
      "skip",
      "--speed",
      "1",
    ]);
    const second = await capture([
      replay,
      "-o",
      join(scratch, "b.mp4"),
      "--mode",
      "even",
      "--speed",
      "1",
    ]);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    const a: unknown = JSON.parse(readFileSync(join(scratch, "a.frames.manifest.json"), "utf8"));
    const b: unknown = JSON.parse(readFileSync(join(scratch, "b.frames.manifest.json"), "utf8"));
    expect(a).toMatchObject({ mode: "skip", frames: OPENING_FRAMES + 2 });
    expect(b).toMatchObject({ mode: "even", frames: OPENING_FRAMES + 2 });
  },
);
