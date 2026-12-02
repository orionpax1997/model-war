/**
 * 帧元数据:后一段(字幕/解说)唯一要读的东西。
 *
 * 断言打的是**落盘后的形状**(键名、顺序、值),因为跨段契约就在这份 JSON 上:
 * 它增删一栏,第二段读不到就会静默降级。
 */

import { expect, it } from "vitest";

import type { ReplayTickLine } from "@model-war/replay";

import type { SeatView } from "./replay-frame.js";
import { renderManifestOf } from "./manifest.js";
import { FPS, framesOf, OPENING_FRAMES, withOpening } from "./timeline.js";

const SEATS: readonly SeatView[] = [
  { seat: 0, model: "alpha", color: "#e74c3c" },
  { seat: 1, model: "beta", color: "#3498db" },
];

const tick = (
  at: number,
  options: { resources?: number; event?: string } = {},
): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: [
    { index: 0, resources: options.resources ?? 4, alive: true, exceptionTicks: 0 },
    { index: 1, resources: 4, alive: false, exceptionTicks: 0 },
  ],
  units: [
    { id: 44, owner: 0, type: "melee", x: 1, y: 1, hp: 12, carrying: 0 },
    { id: 59, owner: 1, type: "worker", x: 2, y: 2, hp: 2, carrying: 0 },
  ],
  sites: [],
  events: options.event === undefined ? [] : [{ kind: "unit-destroyed" as const, subjectId: 44 }],
  stateHash: "c".repeat(64),
});

it("每帧带齐后一段要的六项事实,且键名稳定", () => {
  const frames = framesOf([tick(0), tick(1, { event: "unit-destroyed" })], "even", 1);
  const manifest = renderManifestOf({
    replay: "runs/x/replay.jsonl",
    map: "fortress-core.json",
    mapHash: "e".repeat(64),
    mode: "even",
    frames,
    seats: SEATS,
  });

  expect(manifest.fps).toBe(FPS);
  expect(manifest.frames).toBe(2);
  expect(manifest.manifest[1]).toEqual({
    frame: 1,
    tick: 1,
    stage: "battle",
    timeSec: 1 / FPS,
    events: [{ kind: "unit-destroyed", subjectId: 44 }],
    unitsCount: 2,
    resources: [4, 4],
    alive: [true, false],
    seats: SEATS,
  });
});

it("开场帧带 stage=opening:第二段不能把亮相当第 0 回合战况", () => {
  const battle = framesOf([tick(0), tick(1)], "even", 1);
  const frames = withOpening(battle);
  const manifest = renderManifestOf({
    replay: "r",
    map: "m",
    mapHash: "h",
    mode: "even",
    frames,
    seats: SEATS,
  });
  const opening = manifest.manifest.filter((frame) => frame.stage === "opening");
  expect(opening).toHaveLength(OPENING_FRAMES);
  expect(manifest.manifest.filter((frame) => frame.stage === "battle")).toHaveLength(2);
  // 开场帧复用的是 tick 0,所以它们的 tick 全是 0;分界靠 stage,不靠 tick。
  expect(new Set(opening.map((frame) => frame.tick))).toEqual(new Set([0]));
  expect(manifest.manifest[OPENING_FRAMES]?.stage).toBe("battle");
  expect(manifest.manifest[OPENING_FRAMES]?.timeSec).toBeCloseTo(OPENING_FRAMES / FPS, 6);
});

it("事件只有 kind + subjectId:不在这里编属主(属主要回查相邻 tick)", () => {
  const frames = framesOf([tick(0, { event: "unit-destroyed" })], "even", 1);
  const manifest = renderManifestOf({
    replay: "r",
    map: "m",
    mapHash: "h",
    mode: "even",
    frames,
    seats: SEATS,
  });
  const [first] = manifest.manifest;
  expect(Object.keys(first!.events[0]!).sort()).toEqual(["kind", "subjectId"]);
});
