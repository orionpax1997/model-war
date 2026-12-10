/**
 * 兵种目录生产函数:数值取自 `rulesets/v3.json`、中文名/定位从键清单说明拆出、
 * 派生栏(`captureRate`/`canHarvest`)按头注的判据落值。
 */

import { expect, it } from "vitest";

import type { WholeFileArtifact } from "./artifact.ts";
import { unitCatalogV3 } from "./unit-catalog.ts";

type CatalogUnit = {
  readonly unitType: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly role: string;
  readonly cost: number;
  readonly hp: number;
  readonly damage: number;
  readonly range: number;
  readonly speed: number;
  readonly spawnTicks: number;
  readonly canHarvest: boolean;
  readonly captureRate: number;
};

const catalog = JSON.parse((unitCatalogV3 as WholeFileArtifact).produce()) as {
  ruleset: string;
  captureTicks: number;
  units: readonly CatalogUnit[];
};

it("目录覆盖四兵种且数值与 v3 取值一致", () => {
  expect(unitCatalogV3.id).toBe("rules-v3-units-catalog");
  expect(unitCatalogV3.path).toBe("docs/rules-v3-units.json");
  expect(catalog.ruleset).toBe("v3");
  expect(catalog.captureTicks).toBe(10);
  expect(catalog.units.map((unit) => unit.unitType)).toEqual([
    "worker",
    "melee",
    "ranged",
    "cavalry",
  ]);
  expect(catalog.units.find((unit) => unit.unitType === "cavalry")).toMatchObject({
    nameZh: "骑兵",
    nameEn: "Cavalry",
    cost: 12,
    hp: 10,
    damage: 4,
    range: 1,
    speed: 2,
    spawnTicks: 6,
  });
});

it("派生栏:captureRate 恒等于 speed,canHarvest 只有 worker", () => {
  for (const unit of catalog.units) {
    expect(unit.captureRate).toBe(unit.speed);
    expect(unit.canHarvest).toBe(unit.unitType === "worker");
    expect(unit.nameZh).not.toBe("");
    expect(unit.role).not.toBe("");
  }
  // 中文名正是键清单说明冒号前的那截(结构化拆分,不另立一份译名表)。
  expect(catalog.units.map((unit) => unit.nameZh)).toEqual(["农民", "近战", "远程", "骑兵"]);
});
