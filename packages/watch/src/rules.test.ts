/**
 * 渲染参数装载:血条基准与占领进度满格来自 `rulesets/<版本>.json`,不写死在渲染器里。
 *
 * 断言打的是**装载结果与拒跑条件**:这几个数一改,血条与进度弧就会画错,而画面上看不出
 * 「比例基准是猜的」——所以读不到必须拒跑,不能退化成默认值。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import { loadRenderRules, RulesetLookupError } from "./rules.js";

const repoRoot = join(import.meta.dirname, "../../..");

let scratch = "";
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "watch-rules-"));
  mkdirSync(join(scratch, "rulesets"));
});
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

it("仓库里的 v2 规则集:四条兵种线都取到 hp,占领满格是 captureTicks", () => {
  const rules = loadRenderRules(repoRoot, "v2");
  expect(rules.maxHpOf("worker")).toBeGreaterThan(0);
  expect(rules.maxHpOf("melee")).toBeGreaterThan(rules.maxHpOf("worker"));
  expect(rules.maxHpOf("unknown-type")).toBe(1);
  // 战绩归因要的两个数同路读出:worker 恒 0 伤(不可能是凶手),远程射程大于近战。
  expect(rules.damageOf("worker")).toBe(0);
  expect(rules.damageOf("melee")).toBeGreaterThan(0);
  expect(rules.rangeOf("ranged")).toBeGreaterThan(rules.rangeOf("melee"));
  expect(rules.captureTicks).toBeGreaterThan(0);
});

it("规则集版本由回放决定:`v1` 也读得出来,不是写死 v2", () => {
  const rules = loadRenderRules(repoRoot, "v1");
  expect(rules.maxHpOf("melee")).toBeGreaterThan(0);
});

it("文件不存在:拒跑(RulesetLookupError),不静默用默认值", () => {
  expect(() => loadRenderRules(scratch, "v9")).toThrowError(RulesetLookupError);
});

it("缺兵种线 / 缺 captureTicks / 非法 JSON:三种都拒跑并点名路径", () => {
  writeFileSync(join(scratch, "rulesets", "v3.json"), JSON.stringify({ captureTicks: 10 }));
  expect(() => loadRenderRules(scratch, "v3")).toThrowError(/v3\.json.*worker\.hp/);

  writeFileSync(
    join(scratch, "rulesets", "v4.json"),
    JSON.stringify({
      worker: { hp: 2, range: 1, damage: 0 },
      melee: { hp: 12, range: 1, damage: 3 },
      ranged: { hp: 4, range: 2, damage: 2 },
      cavalry: { hp: 6, range: 1, damage: 2 },
    }),
  );
  expect(() => loadRenderRules(scratch, "v4")).toThrowError(/captureTicks/);

  writeFileSync(join(scratch, "rulesets", "v5.json"), "{ 不是 JSON");
  expect(() => loadRenderRules(scratch, "v5")).toThrowError(/不是合法 JSON/);

  // range/damage 与 hp 同级:缺数即拒跑(射程读错会把真凶手排除、归错 K,比拒跑坏)。
  writeFileSync(
    join(scratch, "rulesets", "v6.json"),
    JSON.stringify({
      worker: { hp: 2, damage: 0 },
      melee: { hp: 12, range: 1, damage: 3 },
      ranged: { hp: 4, range: 2, damage: 2 },
      cavalry: { hp: 6, range: 1, damage: 2 },
      captureTicks: 10,
    }),
  );
  expect(() => loadRenderRules(scratch, "v6")).toThrowError(/v6\.json.*worker\.range/);
});
