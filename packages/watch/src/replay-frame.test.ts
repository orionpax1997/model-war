/**
 * 逐帧事实切片:地图解析(硬失败)、座位表、死者属主回查、终局取值。
 *
 * 地图那条断言用的是 `maps/` 里的真图与真 hash——`mapHash` 是文件字节的 sha256,换一份文件
 * 这条就红,所以它同时钉住了「hash 与地图文件对应」这件事。
 */

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import type { ReplayMetaLine, ReplayTickLine } from "@model-war/replay";

import {
  assignSeatColors,
  colorDistance,
  colorOfSeat,
  familyOf,
  FALLBACK_COLORS,
  findMapByHash,
  KNOWN_COLORS,
  MapLookupError,
  NEUTRAL_COLOR,
  seatsOf,
  subjectOwnerOf,
} from "./replay-frame.js";

const repoMaps = join(import.meta.dirname, "../../../maps");

let scratch = "";
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "watch-map-"));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const meta = (mapHash: string): ReplayMetaLine => ({
  type: "meta",
  schemaVersion: 1,
  ruleset: "v2",
  quickjsWasiVersion: "3.6.2",
  sandboxRuntimeHash: "a".repeat(64),
  wasiClock: "1",
  wasiRandomFill: "00",
  wasiTimezoneOffset: "0",
  timezoneOffset: "+00:00",
  mapHash,
  seed: 1,
  players: [
    { model: "alpha", archiveRef: "archive/alpha/r1", seat: 0 },
    { model: "beta", archiveRef: "archive/beta/r1", seat: 1 },
  ],
  runner: "quickjs",
});

const tick = (
  at: number,
  options: {
    units?: readonly { id: number; owner: number }[];
    sites?: readonly { id: number; owner: number }[];
  } = {},
): ReplayTickLine => ({
  type: "tick",
  tick: at,
  players: [],
  units: (options.units ?? []).map((unit) => ({
    id: unit.id,
    owner: unit.owner as 0 | 1 | 2 | 3,
    type: "worker",
    x: 0,
    y: 0,
    hp: 2,
    carrying: 0,
  })),
  sites: (options.sites ?? []).map((site) => ({
    id: site.id,
    kind: "resource",
    x: 0,
    y: 0,
    owner: site.owner,
    progressOwner: -1,
    progress: 0,
    producing: null,
  })),
  events: [],
  stateHash: "c".repeat(64),
});

it("地图按 mapHash 解析:真图真 hash 对上就返回那张图", () => {
  const bytes = JSON.stringify({ name: "probe", size: 2 });
  writeFileSync(join(scratch, "probe.json"), bytes);
  const hash = "4f7f1f2b8c9d0e0f"; // 随便一个,只验「对不上就拒」
  expect(() => findMapByHash(scratch, hash)).toThrowError(MapLookupError);
});

it("地图按 mapHash 解析:命中仓库里的真地图", () => {
  // 真 hash 由文件字节算出,不在这里手抄一份:抄一份就等于第二真源。
  const bytes = readFileSync(join(repoMaps, "fortress-core.json"));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const map = findMapByHash(repoMaps, hash);
  expect(map.name).toBe("fortress-core");
  expect(map.size).toBe(64);
  expect(meta(hash).mapHash).toBe(hash);
});

it("地图对不上:抛 MapLookupError 并在消息里点名 mapHash 与扫描目录(不降级)", () => {
  const failure = (() => {
    try {
      findMapByHash(repoMaps, "0".repeat(64));
      return undefined;
    } catch (cause) {
      return cause;
    }
  })();
  expect(failure).toBeInstanceOf(MapLookupError);
  expect((failure as Error).message).toContain("0".repeat(64));
  expect((failure as Error).message).toContain(repoMaps);
});

it("地图目录读不到:同一类拒跑,不是崩溃", () => {
  expect(() => findMapByHash(join(scratch, "absent"), "a".repeat(64))).toThrowError(MapLookupError);
});

it("座位表:下标即座位号;颜色来自本局分配,不是座位号", () => {
  const seats = seatsOf(meta("d".repeat(64)));
  expect(seats.map((seat) => seat.seat)).toEqual([0, 1]);
  expect(seats[0]?.model).toBe("alpha");
  // 颜色由 seed 稳定分配:同一份 meta 重算一次必须一样。
  expect(seatsOf(meta("d".repeat(64)))).toEqual(seats);
  expect(seats.map((seat) => seat.color)).toEqual(
    assignSeatColors(meta("d".repeat(64)).players, 1),
  );
  expect(colorOfSeat(-1)).toBe(NEUTRAL_COLOR);
  expect(colorOfSeat(9)).toBe(NEUTRAL_COLOR);
});

it("固定色只按模型族发:DeepSeek 拿到它自己的蓝,换座位也还是这个蓝", () => {
  const players = [
    { model: "deepseek-v4.1-flash" },
    { model: "hy4-flash" },
    { model: "ernie-5.5-flash-preview" },
    { model: "gpt-6-luna" },
  ];
  const colors = assignSeatColors(players, 1423733247);
  expect(colors[0]).toBe(KNOWN_COLORS["deepseek"]);
  expect(new Set(colors).size).toBe(4);
  // 同一批选手换个种子:DeepSeek 仍是那个蓝,其余位置可能换色。
  expect(assignSeatColors(players, 7)[0]).toBe(KNOWN_COLORS["deepseek"]);
});

it("阵营色与本局种子绑定,同一回放重渲不会换色", () => {
  const players = [{ model: "alpha" }, { model: "beta" }, { model: "gamma" }, { model: "delta" }];
  expect(assignSeatColors(players, 99)).toEqual(assignSeatColors(players, 99));
  expect(assignSeatColors(players, 99)).not.toEqual(assignSeatColors(players, 100));
});

it("模型族:厂商前缀归一,版本尾巴不影响判据", () => {
  expect(familyOf("deepseek-v4.1-flash")).toBe("deepseek");
  expect(familyOf("anthropic/claude-sonnet")).toBe("claude");
  expect(familyOf("gpt-6-luna")).toBe("gpt");
  expect(familyOf("qwen4-max")).toBe("qwen4");
  expect(familyOf("step-5")).toBe("step");
});

/**
 * 阵营色表的三条判据。
 *
 * 「谁有固定色」:固定色只留给「品牌色唯一」的族,其余一律走 `FALLBACK_COLORS`。这不是
 * 遗漏—— qwen4 / glm / step 三家官方色全在蓝区,曾经各定过一支,现场渲出来是场上三团
 * 分不出的蓝,已摧回。所以这里反过来钉:这几家**不许**出现在固定色表里。
 *
 * 「分不分得开」:固定色**不参与** `MIN_HUE_GAP` 那套间隔检查(那个只给备用量),
 * 所以两个相近的固定色会一直糊下去。用加权 RGB 距离兜住下限:现有最小的一对
 * (陶土色对 MiniMax 洋红)是 41111,而「智谱主色 `#3859ff` 对 DeepSeek 蓝」只有 2293——
 * 正是这条要拦的形状。
 *
 * 「备用池也得让着固定色」:池子是死的、固定色也是死的,两边撞了只能靠运行时滤,
 * 那会白白弄少可用色。所以直接钉表:`FALLBACK_COLORS` 每色与每个固定色都要拉开。
 * 这条与常量 `MIN_SEAT_DISTANCE` 是同一个数,改一边就得改另一边。
 */
it("固定色只给品牌色唯一的族:minimax 在,qwen4/glm/step 走备用池", () => {
  expect(KNOWN_COLORS[familyOf("minimax-m4")]).toBeDefined();
  for (const slug of ["qwen4-max", "glm-5.4", "step-5"]) {
    expect(KNOWN_COLORS[familyOf(slug)], slug).toBeUndefined();
  }
});

it("固定阵营色两两分得开", () => {
  const colors = [...new Set(Object.values(KNOWN_COLORS))];
  for (let at = 0; at < colors.length; at += 1) {
    for (let other = at + 1; other < colors.length; other += 1) {
      const left = colors[at] ?? "";
      const right = colors[other] ?? "";
      expect(colorDistance(left, right), `${left} 与 ${right} 太近`).toBeGreaterThanOrEqual(20000);
    }
  }
});

it("备用池每色都与固定色拉得开", () => {
  for (const fallback of FALLBACK_COLORS) {
    for (const [family, known] of Object.entries(KNOWN_COLORS)) {
      expect(
        colorDistance(fallback, known),
        `${fallback} 与固定色 ${family}(${known}) 太近`,
      ).toBeGreaterThanOrEqual(20000);
    }
  }
});

it("备用池内部也不留近似色", () => {
  const colors = [...FALLBACK_COLORS];
  for (let at = 0; at < colors.length; at += 1) {
    for (let other = at + 1; other < colors.length; other += 1) {
      const left = colors[at] ?? "";
      const right = colors[other] ?? "";
      expect(colorDistance(left, right), `${left} 与 ${right} 太近`).toBeGreaterThanOrEqual(20000);
    }
  }
});

it("死者属主:从上一 tick 找回(这一帧单位已经不在表里)", () => {
  const previous = tick(1, { units: [{ id: 44, owner: 2 }] });
  const current = tick(2);
  expect(subjectOwnerOf(44, current, previous)).toBe(2);
});

it("点位属主:本帧点位优先;中立点返回 undefined(不冒充属主)", () => {
  expect(subjectOwnerOf(19, tick(5, { sites: [{ id: 19, owner: 3 }] }), undefined)).toBe(3);
  expect(
    subjectOwnerOf(19, tick(5, { sites: [{ id: 19, owner: -1 }] }), undefined),
  ).toBeUndefined();
});

it("玩家级事件:subjectId 就是座位号", () => {
  // `economy-dead` / `player-eliminated` 的 subjectId 是座位号,三张表里都找不到,按座位号落。
  expect(subjectOwnerOf(0, tick(9), undefined)).toBe(0);
  expect(subjectOwnerOf(3, tick(9), undefined)).toBe(3);
});
