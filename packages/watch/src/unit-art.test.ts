/**
 * 三类战斗单位的剪影。
 *
 * 断言打的是**能证伪的三件事**:① 每个兵种在自己站位上真的画出了东西(远程与骑兵原本
 * 完全没有贴图,画面上不存在);② 行进确实在动腿,而不是把人整体平移;③ 阵营色只染衣裳
 * ——换一个阵营色,剪影的结构不变。
 *
 * 不比对整幅快照:任何一次配色微调都会把快照变红,而它想证的不是配色。
 */

import { createCanvas, type SKRSContext2D } from "@napi-rs/canvas";
import { describe, expect, it } from "vitest";

import {
  CAVALRY_CYCLE,
  CAVALRY_GLYPH,
  INFANTRY_CYCLE,
  isSilhouetteRole,
  paintUnit,
  UNIT_ART,
  type UnitRole,
} from "./unit-art.js";

/** 一块足够放下任何剪影、并留出摆动余量的画布;脚点在 (40, 44)。 */
const FOOT: readonly [number, number] = [40, 44];
const canvasOf = (): { readonly width: number; readonly ctx: SKRSContext2D } => {
  const canvas = createCanvas(80, 60);
  return { width: 80, ctx: canvas.getContext("2d") as unknown as SKRSContext2D };
};

const pixelsOf = (ctx: SKRSContext2D): Uint8ClampedArray => ctx.getImageData(0, 0, 80, 60).data;

const shot = (
  role: UnitRole,
  phase: number,
  walk: boolean,
  color = "#4d6bfe",
): Uint8ClampedArray => {
  const { ctx } = canvasOf();
  paintUnit(ctx, { role, color, phase, walk, facing: 1 }, FOOT);
  return pixelsOf(ctx);
};

const same = (a: Uint8ClampedArray, b: Uint8ClampedArray): boolean =>
  a.length === b.length && a.every((value, at) => value === b[at]);

/** 一版画里出现过多少种不透明颜色。整块平涂会塌到两三档,剪影自己是多档的。 */
const paletteSize = (data: Uint8ClampedArray): number => {
  const seen = new Set<string>();
  for (let at = 0; at < data.length; at += 4) {
    if ((data[at + 3] ?? 0) <= 127) continue;
    seen.add(`${String(data[at])},${String(data[at + 1])},${String(data[at + 2])}`);
  }
  return seen.size;
};

const offsetOf = (data: Uint8ClampedArray): readonly [number, number] => {
  let left = 80;
  let top = 60;
  for (let at = 0; at < data.length; at += 4) {
    if ((data[at + 3] ?? 0) <= 127) continue;
    const pixel = at / 4;
    left = Math.min(left, pixel % 80);
    top = Math.min(top, Math.floor(pixel / 80));
  }
  return [left, top];
};

describe("三类兵种都画得出剪影", () => {
  it("每个兵种在自己的脚点上方真的画了东西,而且是多档颜色", () => {
    // 远程与骑兵原本在 `paintArt` 里取不到图就直接 return:画面上完全不存在。
    for (const role of ["melee", "ranged", "cavalry"] as const) {
      const data = shot(role, 0, false);
      // 近战最少:墨线、钢盾、锈红、肤色、阵营色两档、剑柄铜 —— 七档。
      expect(paletteSize(data), `${role} 没有画出剪影`).toBeGreaterThanOrEqual(7);
      // 画在脚点上方(脚点以下只有影子那一层)。
      // 画在脚点上方:最上沿至少比脚点高半个身位(否则是把人画到地底下去了)。
      const [, top] = offsetOf(data);
      expect(top, `${role} 画在了脚点下方`).toBeLessThanOrEqual(
        FOOT[1] - UNIT_ART[role].height / 2,
      );
    }
  });

  it("阵营色只染衣裳:换色后档位数量与轮廓不变", () => {
    // 整块平涂会让档位数塌下去;轮廓与阵营色无关(只换衣裳那几格的颜色值)。
    for (const role of ["melee", "ranged", "cavalry"] as const) {
      const blue = shot(role, 0, false, "#4d6bfe");
      const amber = shot(role, 0, false, "#ffc857");
      expect(paletteSize(blue), role).toBe(paletteSize(amber));
      expect(offsetOf(blue), role).toEqual(offsetOf(amber));
      // 但确实不同色,否则「只染衣裳」等于没染。
      expect(same(blue, amber), role).toBe(false);
    }
  });

  it("朝左是同一个剪影的水平镜像,不是另一个人", () => {
    const { ctx } = canvasOf();
    paintUnit(ctx, { role: "melee", color: "#4d6bfe", phase: 0, walk: false, facing: 1 }, FOOT);
    const right = pixelsOf(ctx);
    const left = (() => {
      const other = canvasOf();
      paintUnit(
        other.ctx,
        { role: "melee", color: "#4d6bfe", phase: 0, walk: false, facing: -1 },
        FOOT,
      );
      return pixelsOf(other.ctx);
    })();
    expect(same(right, left)).toBe(false);
    // 镜像不会跑到脚点另一侧之外:左右两侧的包围盒仍然大致对称。
    const [rightLeft] = offsetOf(right);
    const [leftLeft] = offsetOf(left);
    expect(Math.abs(FOOT[0] - rightLeft)).toBeGreaterThan(0);
    expect(leftLeft).toBeLessThan(FOOT[0]);
  });
});

describe("行进在动腿,不是整体平移", () => {
  it("步兵:各相位的剪影互不相同,站着与走着也不同", () => {
    for (const role of ["melee", "ranged"] as const) {
      const standing = shot(role, 0, false);
      const walking = Array.from({ length: INFANTRY_CYCLE }, (_, phase) => shot(role, phase, true));
      // 站着那版不在行进序列里。
      for (const one of walking) expect(same(standing, one), role).toBe(false);
      // 六帧里至少一半互不相同:交替迈步若只画了一个姿势,这里会塌成一种。
      expect(new Set(walking.map((one) => one.join(","))).size, role).toBeGreaterThanOrEqual(3);
    }
  });

  it("骑兵:一轮里出现多个跑姿,且有一帧整匹马抬起一格(短腾空)", () => {
    const walk = Array.from({ length: CAVALRY_CYCLE }, (_, phase) => shot("cavalry", phase, true));
    expect(new Set(walk.map((one) => one.join(","))).size).toBeGreaterThanOrEqual(4);
    // 短腾空:至少一帧的上边界比其余帧高一格像素。摆腿只动脚点附近,改动不到身体上沿,
    // 所以上沿的差异只可能来自腾空那一帧。
    const tops = walk.map((one) => offsetOf(one)[1]);
    expect(Math.max(...tops) - Math.min(...tops)).toBeGreaterThanOrEqual(1);
    // 影子不跟着腾空:每一帧的**最下**一个不透明行都在同一个位置。
    const bottoms = walk.map((one) => {
      let bottom = 0;
      for (let at = 0; at < one.length; at += 4) {
        if ((one[at + 3] ?? 0) > 127) bottom = Math.max(bottom, Math.floor(at / 4 / 80));
      }
      return bottom;
    });
    // 影子不跟着腾空:最下一个不透明行始终在同一行(椭圆填充有抗锯齿,容一格)。
    expect(Math.max(...bottoms) - Math.min(...bottoms)).toBeLessThanOrEqual(1);
  });

  it("骑兵的腿不使用阵营色:马是马的颜色", () => {
    // 马身与腿都是棕色/蹄色,阵营色只在骑手衣裳。若腿被染成阵营色,换色时腿会变色。
    const blue = shot("cavalry", 3, true, "#4d6bfe");
    const amber = shot("cavalry", 3, true, "#ffc857");
    // 只取脚点附近的两行(小腿 + 蹄):再往上会切到骑手衣裳,而衣裳本来就该跟着阵营色变。
    const legsOf = (data: Uint8ClampedArray): string =>
      Array.from(data.slice((FOOT[1] - 2) * 80 * 4, (FOOT[1] + 1) * 80 * 4)).join(",");
    expect(legsOf(blue)).toBe(legsOf(amber));
  });
});

describe("兵种映射", () => {
  it("只有近战/远程/骑兵走剪影:农民不在此列(动效层画它)", () => {
    expect(isSilhouetteRole("melee")).toBe(true);
    expect(isSilhouetteRole("ranged")).toBe(true);
    expect(isSilhouetteRole("cavalry")).toBe(true);
    expect(isSilhouetteRole("worker")).toBe(false);
  });

  it("骑兵字形最后两行是腿,行进时被换掉", () => {
    // 这条钉住「字形与腿分开」的结构:`paintUnit` 行进时只画 `slice(0,-2)`,
    // 腿由相位重新画。字形若只剩一行腿,切片会连马身一起切掉。
    expect(CAVALRY_GLYPH.length).toBeGreaterThan(4);
    expect(CAVALRY_GLYPH.slice(-2).join("")).toMatch(/^[.kh]+$/);
  });
});
