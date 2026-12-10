/**
 * 兵种目录(`docs/rules-v3-units.json`):随规则集版本交付的结构化兵种表。
 *
 * 落点在契约目录**之外**:`docs/rules-v3/` 是模型契约的挂载源(清单外文件会被
 * 契约挂载门禁判违规,且进契约会改变整棵契约树的哈希),而这份目录的消费者是
 * 下游解说流水线、不是参赛模型。版本仍由文件名承担(v3)。
 *
 * ── 为什么需要这一件 ──
 *
 * 下游(视频解说流水线)要按兵种讲造价/血量/射程/占点速率,但规则集 JSON 里只有
 * 键名与数字,中文名只存在于键清单的说明散文里(「农民:无攻击能力…」)。让每个
 * 消费者自己拆散文、抄数字,就是在复制第二份真源。这一件把两边拼成一份机器可读的
 * 目录:数值取自 `rulesets/v3.json`,中文名与定位从键清单说明拆出(格式变了就在
 * 这里当场抛,不渲染半截目录)。
 *
 * ── 两个派生栏的来源(写死在这里的判据,改机制时同步改)──
 *
 * - `captureRate`(占点推进速率/tick)恒等于 `speed`:占领机没有第二张速率表
 *   (见引擎 `processor/capture.ts`)。显式输出这一栏,下游不必读规则正文才知道
 *   「骑兵占点快一倍」。
 * - `canHarvest`(能否采集)只有 worker 为真:引擎采集判据 `canHarvest(unit)`
 *   只认 worker(见引擎 `processor/intent-verdicts.ts`)。规则集里没有这一栏,
 *   用 `damage == 0` 推导在当前取值下成立但脆弱(那是「无攻击能力」的判据,
 *   两件事只是恰好同指一个兵种),故在此显式立表并注明来源。
 *
 * 英文名没有真源(规则集里只有 id 本身),`nameEn` 在此定名
 * (Worker/Melee/Ranged/Cavalry)——这一处就是它的唯一家。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { RULESET_KEY_CATALOG, RULESET_UNIT_KEYS } from "@model-war/schema";
import type { Ruleset, UnitStats } from "@model-war/schema";

import type { GeneratedArtifact } from "./artifact.ts";

/** 取值文件(相对仓库根)。目录只随 active 规则集出这一份(v3)。 */
const TRUTH_V3_RELATIVE_PATH = "rulesets/v3.json";

/** 取值文件的绝对路径(与数值表生产函数同一算法:从本文件上溯仓库根)。 */
const truthPathOf = (relative: string): string =>
  resolve(import.meta.dirname, "../../../..", relative);

/** 英文名:id 首字母大写的可读形。本表是英文名的唯一家(见文件头注)。 */
const NAME_EN: Readonly<Record<string, string>> = {
  worker: "Worker",
  melee: "Melee",
  ranged: "Ranged",
  cavalry: "Cavalry",
};

/** 能否采集:只有 worker(见文件头注)。 */
const CAN_HARVEST: Readonly<Record<string, boolean>> = {
  worker: true,
  melee: false,
  ranged: false,
  cavalry: false,
};

const readTruth = (truthPath: string): Ruleset => {
  const parsed: unknown = JSON.parse(readFileSync(truthPath, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`取值文件 ${truthPath} 不是对象。`);
  }
  return parsed as Ruleset;
};

const statsOf = (truth: Ruleset, key: string, truthPath: string): UnitStats => {
  const value = truth[key as keyof Ruleset];
  if (typeof value !== "object" || value === null) {
    throw new Error(`取值文件 ${truthPath} 的 \`${key}\` 不是兵种属性对象。`);
  }
  const stats = value as Partial<UnitStats>;
  for (const field of ["cost", "hp", "damage", "range", "speed", "spawnTicks"] as const) {
    if (typeof stats[field] !== "number") {
      throw new Error(`取值文件 ${truthPath} 的 \`${key}.${field}\` 不是整数。`);
    }
  }
  return stats as UnitStats;
};

/** 键清单说明「中文名:一句定位」→ 拆成两栏;格式不符当场抛(不猜)。 */
const nameAndRoleOf = (key: string): { nameZh: string; role: string } => {
  const description = RULESET_KEY_CATALOG[key as keyof typeof RULESET_KEY_CATALOG].description;
  const cut = description.indexOf(":");
  if (cut <= 0) {
    throw new Error(`键清单里 \`${key}\` 的说明不是「中文名:定位」形态,拆不出中文名。`);
  }
  return { nameZh: description.slice(0, cut), role: description.slice(cut + 1) };
};

const catalogContent = (): string => {
  const truthPath = truthPathOf(TRUTH_V3_RELATIVE_PATH);
  const truth = readTruth(truthPath);
  if (typeof truth.captureTicks !== "number") {
    throw new Error(`取值文件 ${truthPath} 的 \`captureTicks\` 不是整数。`);
  }
  const units = RULESET_UNIT_KEYS.map((key) => {
    const stats = statsOf(truth, key, truthPath);
    const { nameZh, role } = nameAndRoleOf(key);
    const nameEn = NAME_EN[key];
    const canHarvest = CAN_HARVEST[key];
    if (nameEn === undefined || canHarvest === undefined) {
      throw new Error(`兵种 \`${key}\` 在目录常量表里没有英文名/采集判据。`);
    }
    return {
      unitType: key,
      nameZh,
      nameEn,
      role,
      cost: stats.cost,
      hp: stats.hp,
      damage: stats.damage,
      range: stats.range,
      speed: stats.speed,
      spawnTicks: stats.spawnTicks,
      canHarvest,
      // 占点推进速率 = 兵种速度(占领机无第二张表,见文件头注)。
      captureRate: stats.speed,
    };
  });
  return `${JSON.stringify({ ruleset: "v3", captureTicks: truth.captureTicks, units }, null, 2)}\n`;
};

/** 兵种目录整文件。落点 `docs/rules-v3-units.json`,取值自 `rulesets/v3.json`。 */
export const unitCatalogV3: GeneratedArtifact = {
  id: "rules-v3-units-catalog",
  form: "whole-file",
  path: "docs/rules-v3-units.json",
  produce: catalogContent,
};
