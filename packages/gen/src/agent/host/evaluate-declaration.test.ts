/**
 * 「买的和卖的一样」：`evaluate` 的**声明**承诺的输出形状，必须与它**真的输出**同形。
 *
 * ── 这一条用例防的是什么 ──
 *
 * 真档里模型手里只有两样东西：请求里的工具声明（`AGENT_TOOLS` 的 `description`）与那一次调用的
 * stdout。声明当时承诺「回聚合对差表、逐场一行、最差几场的展开」，而 stdout 只有对差表——于是
 * 模型按声明去找逐场一行，找不到，只能拿 `grep` 去摸 `.observations/<n>.md`（spec 的
 * User Story 13）。这类不一致在读侧完全看不出来：每一个文件单独读都对，是**两处承诺对不上**。
 *
 * ── 判据的口径 ──
 *
 * 不要求逐字相同（两处给不同的读者写，措辞本来该不同），只要求**关键名词都到位**：声明里承诺
 * 的每一项，要么出现在 stdout 里，要么有一行**显式导航**指向它。所以判据是「关键名词集合 ⊆
 * 声明 ∪ stdout」，且声明与 stdout 都提到同一批名词。
 *
 * 同时钉住第三件事：那份导航必须说清「落在哪个文件、文件里还剩什么、怎么取到它」——只说
 * 「明细在那边」等于让模型回去猜节号，那是同一种失败换了个形状。
 */

import { existsSync } from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { TRIAL_MATCHES_PER_CANDIDATE } from "@model-war/schema";

import { completeGridTrial } from "../../trial-grid.fixture.js";
import { gridPlanFixture } from "../../trial-plan.fixture.js";
import { AGENT_TOOLS } from "../tools.js";
import { createEvaluateService, type EvaluateServiceDeps } from "./evaluate-service.js";
import { TOOL_USAGE } from "./dispatcher.js";

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

/** 声明里那一条（`evaluate`）：模型读到的「你会拿到什么」。 */
const declaredEvaluate = (): string => {
  const declaration = AGENT_TOOLS.find((tool) => tool.name === "evaluate");
  expect(declaration, "`evaluate` 必须在 AGENT_TOOLS 里声明").toBeDefined();
  return declaration?.description ?? "";
};

/** stdout 的**主语**：一次真跑的 `evaluate`（跑满整张网格、预算未触限）。 */
const stdoutOfEvaluate = async (): Promise<string> => {
  const workspaceDir = tempDir("model-war-eval-decl-ws-");
  writeFileSync(join(workspaceDir, "script.ts"), "export function onTick(): void {}\n", "utf8");
  const deps: EvaluateServiceDeps = {
    root: tempDir("model-war-eval-decl-root-"),
    model: "alpha",
    runId: "r1",
    plan: gridPlanFixture,
    trial: completeGridTrial({ plan: gridPlanFixture() }),
    maxBytes: 32_768,
    validate: () => ({ passed: true, stdout: "", errors: [] }),
    compile: (options) => {
      const jsPath = join(options.stagingDir, "script.js");
      writeFileSync(jsPath, "// compiled\n", "utf8");
      return { ok: true, jsPath, diagnostics: "", tscVersion: "7.0.2" };
    },
  };
  const outcome = await createEvaluateService(deps)({
    workspaceDir,
    call: 1,
    limit: 3,
    step: 1,
  });
  expect(outcome.exitCode).toBe(0);
  // 观测文件真的落在那儿：那行导航指向的东西必须存在，否则它就是一句空头承诺。
  expect(existsSync(join(workspaceDir, ".observations", "1.md"))).toBe(true);
  return outcome.stdout;
};

/**
 * 声明与 stdout 都要说到的**关键名词**。
 *
 * 每一项都是模型会照着去找的东西：它读到「逐场一行」就会在 stdout 里找，或者在导航里找那个
 * 节名。名词选得越具体越好的那种（「对差表」而不是「表」），否则这条判据会被同义改写绕开。
 */
const CONTRACT_NOUNS = ["对差表", "逐场", "最差", "总分", "次"] as const;

it("声明承诺的输出形状与 stdout 同形：「买的和卖的一样」", async () => {
  const declaration = declaredEvaluate();
  const usage = TOOL_USAGE.evaluate;
  const stdout = await stdoutOfEvaluate();

  // ── 两处承诺先说同一件事：声明（请求里）与用法（参数被拒时回的那一页）不许分叉 ──
  //
  // 门禁只对住 `prompts/agent.md` 的宿主工具一节，`TOOL_USAGE` 是第三处手写文案，没有人盯它；
  // 它却在 `evaluate --help` 那一步直接回给模型。两处对「输出形状」的说法因此在这里被绑上。
  for (const noun of CONTRACT_NOUNS) {
    expect(declaration, `工具声明里没提「${noun}」`).toContain(noun);
    expect(usage, `TOOL_USAGE.evaluate 里没提「${noun}」`).toContain(noun);
  }

  // ── 声明承诺的每一项都在 stdout 里出现（或有一行显式导航指向它）──
  //
  // 「逐场」「最差」这两项**正文**不进 stdout（那是两万多字符），所以它们只能由导航行说到。
  // 判据因此写成「stdout 里出现」，而导航行是 stdout 的一部分——这正是「显式导航」的意思。
  for (const noun of CONTRACT_NOUNS) {
    expect(stdout, `stdout 里既没有「${noun}」，也没有指向它的导航`).toContain(noun);
  }

  // ── 导航必须可执行：落到哪个文件、文件里还有什么、怎么取到它 ──
  const nav = stdout.trimEnd().split("\n").at(-1) ?? "";
  expect(nav).toContain("/workspace/.observations/1.md");
  // 回执已经含对差表与逐场一行，所以导航只该点第三节与尾注——点「一、」「二、」就是让模型
  // 去文件里找两节已经不在那儿的正文（那正是这条用例要挡的「两处承诺对不上」）。
  expect(nav).toContain("三、");
  expect(nav).toContain("尾注");
  expect(nav).toContain("sed -n");

  // ── 头条在前、导航在后：模型读第一段就该知道「这次打了多少分」 ──
  const first = stdout.split("\n")[0] ?? "";
  expect(first).toContain("总分");
  expect(first).toContain("均 1.50/12场");
  expect(first).toContain("第 1/3 次");
});

it("「通过」不再是判定词：跑完只说明预算没触限，不说明分数好看", async () => {
  // spec 明确要求：`通过(N/N 场)` 这种与成绩混淆的事实改成「预算未触限(N/N 场)」。
  // 真档里模型把「通过」读成「这版可以了」，于是不再评测——而那只是「没超预算」。
  const stdout = await stdoutOfEvaluate();
  expect(stdout).not.toContain("通过");
  const matches = TRIAL_MATCHES_PER_CANDIDATE;
  expect(stdout).toContain(`预算未触限（${String(matches)}/${String(matches)} 场）`);
});
