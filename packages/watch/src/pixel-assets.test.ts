/**
 * 素材包与替色:`pack.json` 是外观的真源,替色只按阵营色。
 *
 * 断言打三件事:① 包读不出来就拒跑(不静默画一张没素材的图);② 替色确实换了色相
 * 而不动透明区;③ 中立压灰与有主上色必须分得开。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, expect, it } from "vitest";

import {
  contactAnchor,
  loadPack,
  paintArt,
  PackLookupError,
  readPackManifest,
} from "./pixel-assets.js";

const scratch = mkdtempSync(join(tmpdir(), "watch-pack-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const write = (name: string, body: string): void => {
  writeFileSync(join(scratch, name), body);
};

it("包描述缺 tint:拒跑,不猜一个默认涂装判据", () => {
  write("pack.json", JSON.stringify({ name: "x", art: {} }));
  expect(() => readPackManifest(scratch)).toThrowError(PackLookupError);
});

it("包描述读得到:art/tint/terrain 原样取回", () => {
  write(
    "pack.json",
    JSON.stringify({
      name: "probe",
      attribution: "first-party",
      art: { worker: "kits/worker.png" },
      tint: { hueMin: 0.47, hueMax: 0.72, minSaturation: 0.27 },
      terrain: { grass: [140, 185, 107], road: [142, 157, 123], roadEdge: [155, 172, 123] },
    }),
  );
  const manifest = readPackManifest(scratch);
  expect(manifest.name).toBe("probe");
  expect(manifest.art["worker"]).toBe("kits/worker.png");
  expect(manifest.tint.minSaturation).toBe(0.27);
  expect(manifest.terrain?.["grass"]).toEqual([140, 185, 107]);
});

it("包里缺某个角色:按角色取图返回 undefined,不抛错(外观缺图不是事实缺块)", () => {
  write(
    "pack.json",
    JSON.stringify({
      name: "probe",
      art: { worker: "kits/absent.png" },
      tint: { hueMin: 0.47, hueMax: 0.72, minSaturation: 0.27 },
    }),
  );
  const pack = loadPack(scratch);
  expect(pack.art("worker")).toBeUndefined();
  expect(pack.art("nobody-defined-this")).toBeUndefined();
});

it("真实素材包:各角色都在(含结算页底纹),且都能取到方图 bytes", () => {
  const pack = loadPack();
  for (const role of ["base", "outpost", "resource", "wall", "bush", "rock", "resultBackdrop"]) {
    expect(pack.art(role), role).toBeDefined();
    expect(pack.art(role)?.width).toBeGreaterThan(0);
  }
  expect(pack.manifest.attribution).not.toBe("");
});

it("真实素材包没有任何兵种贴图:四类单位只有手绘剪影那一种外观", () => {
  // 农民在整段视频里都由 `drawFarmer` 手绘(空手/抬镐/端篮三态必须用轮廓区分);近战、远程、
  // 骑兵由 `unit-art.ts` 的 `paintUnit` 手绘。素材包里一旦又出现兵种图,战场层就会把它画出来
  // ——于是同一支部队有两种长相,而结片面会把其中一种缩进地图框。
  //
  // 这条判据从「只有农民手绘」扩到「四类都手绘」,因为远程与骑兵原本根本没有贴图:
  // 它们在画面上完全不可见,受伤时只剩一条浮空血条。
  const pack = loadPack();
  for (const role of ["worker", "melee", "ranged", "cavalry"]) {
    expect(pack.art(role), role).toBeUndefined();
  }
});

it("替色:同一角色两个阵营色画出来不同;中立再不同(灰)", () => {
  // 替色逻辑本身用据点测:兵种已改手绘,素材包里不再有它们的图。
  const pack = loadPack();
  const size = { width: 20, height: 16 };
  const blue = paintArt(pack, "base", { ...size, color: "#4d6bfe" });
  const amber = paintArt(pack, "base", { ...size, color: "#ffc857" });
  const neutral = paintArt(pack, "base", size);
  expect(blue).toBeDefined();
  const bytes = (canvas: NonNullable<typeof blue>): Uint8ClampedArray =>
    canvas.getContext("2d").getImageData(0, 0, size.width, size.height).data;
  const same = (a: Uint8ClampedArray, b: Uint8ClampedArray): boolean =>
    a.length === b.length && a.every((value, at) => value === b[at]);
  expect(same(bytes(blue!), bytes(amber!))).toBe(false);
  expect(same(bytes(blue!), bytes(neutral!))).toBe(false);
});

it("替色不动透明区:轮廓外的像素保持全透明", () => {
  const pack = loadPack();
  const art = paintArt(pack, "base", { width: 32, height: 32, color: "#e852a0" });
  const data = art!.getContext("2d").getImageData(0, 0, 32, 32).data;
  // 四角必然是轮廓外:素材是居中的小人。
  for (const [x, y] of [
    [0, 0],
    [31, 0],
    [0, 31],
    [31, 31],
  ] as const) {
    expect(data[(y * 32 + x) * 4 + 3]).toBe(0);
  }
});

it("脚锚:最低的稳定接触带,S 形剪影也取到那条腿", () => {
  // 40×40:上半是两条腿(一路到底),右侧一条细线(道具尖角)更低但太窄。
  const solid = (x: number, y: number): number => {
    if (y < 30 && x >= 8 && x <= 16) return 255;
    if (y < 30 && x >= 24 && x <= 32) return 255;
    if (y >= 30 && y < 39 && (x === 12 || x === 28)) return 255;
    return 0;
  };
  const anchor = contactAnchor(solid, 40, 40);
  expect(anchor.y).toBeGreaterThanOrEqual(30);
  expect(anchor.x).toBeGreaterThan(12);
  expect(anchor.x).toBeLessThan(28);
});

it("脚锚:全空剪影不抛错,退化为底边中点", () => {
  expect(contactAnchor(() => 0, 10, 10)).toEqual({ x: 5, y: 10 });
});
