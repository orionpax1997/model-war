/**
 * 陪练池装载：身份解析、摘要校验、缺档拒绝，以及四份钉死身份对着入库副本的核对。
 *
 * 断言对象都是**外部可观察的行为**：交回的四份是什么（id/role/source/摘要）、拒绝理由里
 * 点了谁的名。全部用临时夹具根，不把「本地存在真实 archive」当硬前提；对钉死身份的核对
 * 放在最后一例，读的是入库副本 `fixtures/archive/sparring-ladder/`，同样不用本机档案。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, expect, it } from "vitest";
import { TRIAL_SPARRING_LADDER, type TrialSparringIdentity } from "@model-war/schema";

import { loadSparringPool, sparringPoolScriptsOf } from "./sparring-pool.js";

const scratch = mkdtempSync(join(tmpdir(), "modelwar-sparring-pool-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const sha256 = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");

/** 在夹具根里落一份存档（三件套只写 `script.js` 与 `meta.json`：装载只认前者的字节）。 */
const writeArchive = (root: string, slug: string, runId: string, code: string): string => {
  const dir = join(root, "archive", slug, runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "script.js"), code);
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ model: slug, generatedAt: runId }));
  return sha256(code);
};

const codeOf = (label: string): string => `"use strict";\n// ${label}\nfunction loop() {}\n`;

/**
 * 夹具池：四份钉死身份，摘要按盘上字节现算。
 *
 * 模型 slug 与运行标识**故意与真实榜无关**：这里要钉的是「怎么解析」，不是「谁在榜上」。
 */
const fixture = () => {
  const root = mkdtempSync(join(scratch, "root-"));
  const ladder: readonly TrialSparringIdentity[] = (
    [
      ["top", "ladder-top", "2026-10-01T00-00-00-001Z"],
      ["upper", "ladder-upper", "2026-10-04T00-00-00-004Z"],
      ["lower", "ladder-lower", "2026-10-02T00-00-00-002Z"],
      ["last", "ladder-last", "2026-10-03T00-00-00-003Z"],
    ] as const
  ).map(([role, id, runId]) => ({
    role,
    id,
    runId,
    scriptSha256: writeArchive(root, id, runId, codeOf(id)),
  }));
  return { root, ladder };
};

it("成功装载：四份按 榜首→次强→次弱→末位 交回，摘要取自盘上字节，来源指到存档路径", () => {
  const { root, ladder } = fixture();
  const result = loadSparringPool({ root, ladder });
  expect(result.ok, result.ok ? "" : result.reason).toBe(true);
  if (!result.ok) return;
  const { pool } = result;
  expect(pool.scripts.map((entry) => entry.script.role)).toEqual(["top", "upper", "lower", "last"]);
  // id 是**角色限定**的 `<role>:<slug>`：候选模型自己就是四份之一时不撞名。
  expect(pool.scripts.map((entry) => entry.script.id)).toEqual([
    "top:ladder-top",
    "upper:ladder-upper",
    "lower:ladder-lower",
    "last:ladder-last",
  ]);
  expect(pool.scripts.map((entry) => entry.script.source)).toEqual([
    "archive:ladder-top/2026-10-01T00-00-00-001Z",
    "archive:ladder-upper/2026-10-04T00-00-00-004Z",
    "archive:ladder-lower/2026-10-02T00-00-00-002Z",
    "archive:ladder-last/2026-10-03T00-00-00-003Z",
  ]);
  expect(pool.scripts.map((entry) => entry.script.scriptSha256)).toEqual(
    ladder.map((identity) => identity.scriptSha256),
  );
  // 源码与摘要出自同一份字节：执行器不必再读一次盘。
  expect(pool.scripts.map((entry) => entry.code)).toEqual([
    codeOf("ladder-top"),
    codeOf("ladder-upper"),
    codeOf("ladder-lower"),
    codeOf("ladder-last"),
  ]);
  expect(pool.scripts.map((entry) => entry.path)).toEqual([
    "archive/ladder-top/2026-10-01T00-00-00-001Z/script.js",
    "archive/ladder-upper/2026-10-04T00-00-00-004Z/script.js",
    "archive/ladder-lower/2026-10-02T00-00-00-002Z/script.js",
    "archive/ladder-last/2026-10-03T00-00-00-003Z/script.js",
  ]);
  // 计划要的那一格：四份身份，可直接喂 `buildTrialPlan` 的 `scripts`。
  expect(sparringPoolScriptsOf(pool)).toEqual(pool.scripts.map((entry) => entry.script));
});

it("摘要不符即拒绝：理由指名角色、模型、运行标识、期望与实际摘要", () => {
  const { root, ladder } = fixture();
  const mid = ladder[1]!;
  const tampered = loadSparringPool({
    root,
    ladder: ladder.map((identity, index) =>
      index === 1 ? { ...identity, scriptSha256: "0".repeat(64) } : identity,
    ),
  });
  expect(tampered.ok).toBe(false);
  if (tampered.ok) return;
  // 拒绝理由用中文角色名点名：次强那一份。
  expect(tampered.reason).toContain("次强");
  expect(tampered.reason).toContain(mid.id);
  expect(tampered.reason).toContain(mid.runId);
  expect(tampered.reason).toContain(`archive/${mid.id}/${mid.runId}/script.js`);
  expect(tampered.reason).toContain("0".repeat(64));
  expect(tampered.reason).toContain(mid.scriptSha256);

  // 反过来也一样：钉死值没动、盘上字节被改（「文件被改过」那一路）。
  writeArchive(root, mid.id, mid.runId, codeOf("patched-by-hand"));
  const rewritten = loadSparringPool({ root, ladder });
  expect(rewritten.ok).toBe(false);
  if (rewritten.ok) return;
  expect(rewritten.reason).toContain("内容摘要不符");
  expect(rewritten.reason).toContain(mid.id);
  expect(rewritten.reason).toContain(sha256(codeOf("patched-by-hand")));
});

it("缺档即拒绝：理由指名缺的是哪一份，不崩、不静默跳过", () => {
  const { root, ladder } = fixture();
  const last = ladder[ladder.length - 1]!;
  rmSync(join(root, "archive", last.id, last.runId), { recursive: true, force: true });
  const result = loadSparringPool({ root, ladder });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.reason).toContain("末位");
  expect(result.reason).toContain(last.id);
  expect(result.reason).toContain(last.runId);
  expect(result.reason).toContain(`archive/${last.id}/${last.runId}/script.js`);
  expect(result.reason).toContain("读不到");
  // 存档目录还在、只是那一跑没落 `script.js`：理由指向「那一跑没落产物」，不提拓存档。
  expect(result.reason).toContain("该运行标识下没有 script.js");
  expect(result.reason).not.toContain("整个不存在");
});

it("整个 archive/<slug>/ 不在时理由说清是要拓存档（新 worktree / 干净克隆的真形状）", () => {
  // 真会话常见的那一种：worktree 里 `archive/` 是 gitignored，一份都没有。
  // 与「目录在但缺 script.js」是两种成因，做法也不同，所以文案必须能分开。
  const { root, ladder } = fixture();
  const last = ladder[ladder.length - 1]!;
  rmSync(join(root, "archive", last.id), { recursive: true, force: true });
  expect(existsSync(join(root, "archive", last.id))).toBe(false);
  const result = loadSparringPool({ root, ladder });
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.reason).toContain(last.id);
  expect(result.reason).toContain(`archive/${last.id}/`);
  expect(result.reason).toContain("整个不存在");
  // 指向可做的事：拓存档，且指到写那条命令的文档。
  expect(result.reason).toContain("archive/");
  expect(result.reason).toContain("README");
});

it("对手集合只有四份：候选模型自己的存档不影响陪练池（没有「在位」这一席）", () => {
  const { root, ladder } = fixture();
  const model = "brand-new-model";
  // 即便本机有该模型的存档（含与存档同级的 `feedback-…` 旁挂目录），池子仍是那四份钉死身份。
  writeArchive(root, model, "2026-10-01T00-00-00-001Z", codeOf("own-old"));
  writeArchive(root, model, "2026-10-19T06-30-58-195Z", codeOf("own-newest"));
  mkdirSync(join(root, "archive", model, "feedback-2026-10-20T00-00-00-000Z-deadbeef"), {
    recursive: true,
  });

  const result = loadSparringPool({ root, ladder });
  expect(result.ok, result.ok ? "" : result.reason).toBe(true);
  if (!result.ok) return;
  expect(result.pool.scripts.map((entry) => entry.script.role)).toEqual([
    "top",
    "upper",
    "lower",
    "last",
  ]);
  expect(
    result.pool.scripts
      .map((entry) => entry.script.source)
      .some((source) => source.includes(model)),
  ).toBe(false);
});

/**
 * 钉死身份对着**入库副本**验，不对着本机 `archive/`：`fixtures/archive/sparring-ladder/` 是从真实
 * `archive/` 里逐字节裁出来的 `script.js`（来源与裁剪清单见那里 README）。`archive/` 不入库，按它
 * 守卫只会让这一例在干净克隆上沉默地 skip——而「钉死的摘要与盘上字节一致」正是它唯一要证的事。
 */
const LADDER_FIXTURE_ROOT = fileURLToPath(
  new URL("./fixtures/archive/sparring-ladder", import.meta.url),
);

it("钉死的四份摘要与入库副本的字节一致", () => {
  const result = loadSparringPool({ root: LADDER_FIXTURE_ROOT });
  expect(result.ok, result.ok ? "" : result.reason).toBe(true);
  if (!result.ok) return;
  expect(result.pool.scripts.map((entry) => entry.script)).toEqual(
    TRIAL_SPARRING_LADDER.map((identity) => ({
      id: `${identity.role}:${identity.id}`,
      role: identity.role,
      source: `archive:${identity.id}/${identity.runId}`,
      scriptSha256: identity.scriptSha256,
    })),
  );
  // 摘要 = 盘上字节的 sha256（复算认编译产物），逐字节核。
  for (const entry of result.pool.scripts) {
    expect(entry.script.scriptSha256).toBe(
      createHash("sha256")
        .update(readFileSync(join(LADDER_FIXTURE_ROOT, entry.path)))
        .digest("hex"),
    );
  }
});
