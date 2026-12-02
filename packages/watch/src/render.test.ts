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

const writeReplay = (name: string, options: { mapHash?: string } = {}): string => {
  const path = join(scratch, name);
  writeFileSync(
    path,
    `${linesOf(options)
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

it("地图对不上:退出码 1 并点名 mapHash(不降级出一支没有地形的片子)", async () => {
  const replay = writeReplay("nomap.jsonl", { mapHash: "0".repeat(64) });
  const outcome = await capture([replay, "-o", join(scratch, "nomap.mp4")]);
  expect(outcome.code).toBe(1);
  expect(outcome.stderr).toContain("0".repeat(64));
});

it.skipIf(!hasFfmpeg)("真跑一局:落 mp4 与帧元数据,元数据与成片同源", async () => {
  const replay = writeReplay("ok.jsonl");
  const output = join(scratch, "ok.mp4");
  const outcome = await capture([replay, "-o", output, "--mode", "skip"]);
  expect(outcome.code).toBe(0);
  expect(existsSync(output)).toBe(true);

  // 元数据与视频同名:一个目录里渲染多局时互不覆盖(固定名会静默盖掉上一局)。
  const manifestPath = join(scratch, "ok.frames.manifest.json");
  expect(existsSync(manifestPath)).toBe(true);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    fps: number;
    frames: number;
    map: string;
    manifest: readonly { tick: number; timeSec: number; events: unknown[] }[];
  };
  expect(manifest.map).toBe("fortress-core");
  expect(manifest.fps).toBe(30);
  // skip 判据:两 tick 的 units 都不同,故两帧都留。
  expect(manifest.frames).toBe(2);
  expect(manifest.manifest.map((frame) => frame.tick)).toEqual([0, 1]);
  expect(manifest.manifest[1]!.timeSec).toBeCloseTo(1 / 30, 6);
  expect(manifest.manifest[1]!.events).toEqual([{ kind: "first-contact", subjectId: 1 }]);
});

it.skipIf(!hasFfmpeg)("同目录渲染两局:两份帧元数据各自留存,后一局不覆盖前一局", async () => {
  // 元数据只在编码成功之后才写(编码失败不该留下「这场跑过了」的痕迹),所以这条也走真跑路径,
  // 缺 ffmpeg 时与上一条同一条件跳过。
  const replay = writeReplay("two.jsonl");
  const first = await capture([replay, "-o", join(scratch, "a.mp4"), "--mode", "skip"]);
  const second = await capture([replay, "-o", join(scratch, "b.mp4"), "--mode", "even"]);
  expect(first.code).toBe(0);
  expect(second.code).toBe(0);
  const a = JSON.parse(readFileSync(join(scratch, "a.frames.manifest.json"), "utf8")) as {
    mode: string;
  };
  const b = JSON.parse(readFileSync(join(scratch, "b.frames.manifest.json"), "utf8")) as {
    mode: string;
  };
  expect(a.mode).toBe("skip");
  expect(b.mode).toBe("even");
});
