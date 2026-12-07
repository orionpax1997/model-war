/**
 * 落库地图池的整池判据:`maps/` 目录里**每一张**图都要单图零违规,池级也要零违规。
 *
 * ── 为什么要有这一条(而不是靠 `pool-lint.test.ts`)──────────────────────────
 * 那一组用例构造的是**程序内的合成池**(反例要能只坏一处,才好定位)。合成池证明的是
 * 「规则会响」,它证明不了「落库的这批图是干净的」——后者要对**真实目录**读一遍。
 * 这一点在加图时尤其要紧:新加一张图必须经过四重对称、点位不压墙、最近一圈归属、
 * 两两 Jaccard 这些判据,而合成池不会因为目录里多了一个文件而变。
 *
 * ── 清单是目录,不是手抄的列表 ──────────────────────────────────────────────
 * 文件名来自 `poolMapFileNames(readdirSync(maps))`,与 `map-lint` 入口同一条:
 * 手抄一份「本仓有哪几张图」的列表,迟早与新加的图漂移,而漂移的表象是「新图从没被检查过」。
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { MapDefinition } from "@model-war/schema";
import { expect, it } from "vitest";

import { validateMap } from "../validator.js";
import { poolMapFileNames, poolViolations } from "./pool.js";
import { mapViolations } from "./rules.js";

const MAPS_DIR = fileURLToPath(new URL("../../../../maps", import.meta.url));

it("落库地图池整池合规:每张图单图零违规,池级零违规(新增地图自动纳入)", () => {
  const names = poolMapFileNames(readdirSync(MAPS_DIR));
  expect(names.length).toBeGreaterThan(0);

  const maps: MapDefinition[] = names.map((name) => {
    const path = join(MAPS_DIR, name);
    const result = validateMap(JSON.parse(readFileSync(path, "utf8")));
    // 形状不过时池级结论不可信:先让它在这里停住,而不是让池级判据对着半张图说话。
    expect(result.ok, `${name} 形状不过`).toBe(true);
    return result.ok ? result.map : (undefined as never);
  });

  for (const map of maps) {
    expect(mapViolations(map), `${map.name} 单图有违规`).toEqual([]);
  }
  expect(poolViolations(maps)).toEqual([]);
});
