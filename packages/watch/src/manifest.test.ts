/**
 * 帧元数据:后一段(字幕/解说)唯一要读的东西。
 *
 * 断言打的是**落盘后的形状**(键名、顺序、值),因为跨段契约就在这份 JSON 上:
 * 它增删一栏,第二段读不到就会静默降级。
 */

import { expect, it } from "vitest";

import type { ReplayEvent, ReplayTickLine } from "@model-war/replay";

import type { SeatView } from "./replay-frame.js";
import { renderManifestOf } from "./manifest.js";
import { FPS, framesOf, OPENING_FRAMES, RESULT_FRAMES, withOpening } from "./timeline.js";

const SEATS: readonly SeatView[] = [
  { seat: 0, model: "alpha", color: "#e74c3c" },
  { seat: 1, model: "beta", color: "#3498db" },
];

const tick = (
  at: number,
  options: { resources?: number; event?: ReplayEvent } = {},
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
  events: options.event === undefined ? [] : [options.event],
  stateHash: "c".repeat(64),
});

it("每帧带齐后一段要的六项事实,且键名稳定", () => {
  const frames = framesOf(
    [tick(0), tick(1, { event: { kind: "unit-destroyed", subjectId: 44 } })],
    "even",
    1,
  );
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

it("无归因栏的旧事件原样透传:仍只有 kind + subjectId(向后兼容)", () => {
  const frames = framesOf(
    [tick(0, { event: { kind: "unit-destroyed", subjectId: 44 } })],
    "even",
    1,
  );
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

it("带归因栏的事件原样透传:不裁剪、不补造(killer 三栏逐字进帧表)", () => {
  const attributed: ReplayEvent = {
    kind: "unit-destroyed",
    subjectId: 44,
    killerUnitId: 59,
    killerSeat: 1,
    killerUnitType: "ranged",
  };
  const captured: ReplayEvent = {
    kind: "site-captured",
    subjectId: 7,
    siteId: 7,
    siteKind: "resource",
    x: 3,
    y: 4,
    fromSeat: -1,
    toSeat: 0,
    capturerUnitIds: [44],
    capturerUnitTypes: ["cavalry"],
    captureDurationTicks: 6,
  };
  const frames = framesOf(
    [tick(0, { event: attributed }), tick(1, { event: captured })],
    "even",
    1,
  );
  const manifest = renderManifestOf({
    replay: "r",
    map: "m",
    mapHash: "h",
    mode: "even",
    frames,
    seats: SEATS,
  });
  expect(manifest.manifest[0]!.events).toEqual([attributed]);
  expect(manifest.manifest[1]!.events).toEqual([captured]);
});

it("result 进帧表:结算段在成片尾部,第二段不许重新爬回放", () => {
  const battle = framesOf([tick(0), tick(1)], "even", 1);
  const result = {
    type: "result" as const,
    rankings: [1, 2, 3, 4],
    reason: "victory" as const,
    territoryScores: [12, 6, 2, 0],
  };
  const frames = [
    ...withOpening(battle),
    ...Array.from({ length: RESULT_FRAMES }, (_, at) => ({
      index: OPENING_FRAMES + battle.length + at,
      timeSec: (OPENING_FRAMES + battle.length + at) / FPS,
      tick: battle.at(-1)!.tick,
      stage: "result" as const,
      hold: true as const,
    })),
  ];
  const manifest = renderManifestOf({
    replay: "r",
    map: "m",
    mapHash: "h",
    mode: "even",
    frames,
    seats: SEATS,
    result,
  });
  // 名次原样引用回放的那一栏:不另定一套名次语义,也不把 `type` 抄进帧表。
  expect(manifest.result).toEqual({
    rankings: [1, 2, 3, 4],
    reason: "victory",
    territoryScores: [12, 6, 2, 0],
  });
  expect(Object.keys(manifest.result ?? {}).sort()).toEqual([
    "rankings",
    "reason",
    "territoryScores",
  ]);
  // 结算帧有自己的 stage:字幕层因此不会把尾部三秒当成末 tick 的战况播报。
  const tail = manifest.manifest.slice(-RESULT_FRAMES);
  expect(tail.every((frame) => frame.stage === "result")).toBe(true);
  // 结算帧复用末 tick,但不再发生事件(与 hold 帧同一条理由)。
  expect(tail.every((frame) => frame.events.length === 0)).toBe(true);
});

it("回放缺 result 行:帧表里没有这一栏(不编造一份空名次)", () => {
  const frames = framesOf([tick(0)], "even", 1);
  const manifest = renderManifestOf({
    replay: "r",
    map: "m",
    mapHash: "h",
    mode: "even",
    frames,
    seats: SEATS,
  });
  expect(manifest.result).toBeUndefined();
  expect(Object.keys(manifest)).not.toContain("result");
});
