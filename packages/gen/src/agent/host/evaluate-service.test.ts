/**
 * `evaluate` 服务:提交身份、候选快照、真网格的完整性闸门与观测外置。
 *
 * 要钉住的五件:
 * 1. 提交面——评的是**当前** `/workspace/script.ts` 那份字节(源与产物的哈希分开交回);
 * 2. 快照即提交——两份字节在**跑之前**落进既有逐候选命名族,`COPYFILE_EXCL` 不覆盖;
 *    此后工作区再怎么改,快照都不动(「快照字节 == 评估时工作区字节」);
 * 3. 观测外置——stdout 给覆盖声明、紧凑对差表与逐场一行;只有最差三场的三栏明细落在
 *    `/workspace/.observations/<n>.md`;观测**原料**(JSONL)进档案(报告侧要从那里复算);
 * 4. 完整性——缺场的网格不产出候选,并把缺了哪几场说给模型听;试跑没落盘同样不产出；
 * 5. 拒绝语义——没有脚本、编译不过、预算触限都不白花一次信息机会。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { TRIAL_MATCHES_PER_CANDIDATE } from "@model-war/schema";

import { sha256Hex } from "../../archive.js";
import { completeGridTrial } from "../../trial-grid.fixture.js";
import { gridPlanFixture } from "../../trial-plan.fixture.js";
import type { CompileFn } from "./check-service.js";
import {
  candidateArtifactFiles,
  candidateObservationsFile,
  candidateScriptFile,
  candidateSourceFile,
  createEvaluateService,
  discardCandidateArtifacts,
  isCandidateArtifactOf,
  type EvaluateServiceDeps,
} from "./evaluate-service.js";

const scratch: string[] = [];

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

/** 一个装得下服务的安装根:服务会把候选证据族写进 `<root>/archive/<slug>/`。 */
const installRoot = (): string => tempDir("model-war-evaluate-root-");

const workspace = (source?: string): string => {
  const dir = tempDir("model-war-evaluate-test-");
  if (source !== undefined) writeFileSync(join(dir, "script.ts"), source, "utf8");
  return dir;
};

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const compileOk: CompileFn = (options) => {
  const jsPath = join(options.stagingDir, "script.js");
  writeFileSync(jsPath, `// compiled from ${options.source}\n`, "utf8");
  return { ok: true, jsPath, diagnostics: "", tscVersion: "7.0.2" };
};

const compileFail: CompileFn = (options) => ({
  ok: false,
  jsPath: join(options.stagingDir, "script.js"),
  diagnostics: "script.ts(2,1): error TS1005: ';' expected.\nscript.ts(9,1): error TS2304: x.",
  tscVersion: "7.0.2",
});

const SOURCE = "export function onTick(): void {}\n";
const plan = gridPlanFixture();

const depsOf = (overrides: Partial<EvaluateServiceDeps> = {}): EvaluateServiceDeps => ({
  root: installRoot(),
  model: "alpha",
  runId: "r1",
  plan: () => plan,
  trial: completeGridTrial(),
  compile: compileOk,
  maxBytes: 32_768,
  validate: () => ({ passed: true, stdout: "", errors: [] }),
  ...overrides,
});

describe("提交面:评的是当前 `/workspace/script.ts`", () => {
  it("交回源路径、源与产物两个哈希、tsc 版本与观测出口", async () => {
    const dir = workspace(SOURCE);
    const service = createEvaluateService(depsOf());
    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 2 });

    expect(outcome.exitCode).toBe(0);
    const submission = outcome.submission;
    expect(submission?.workspacePath).toBe("/workspace/script.ts");
    expect(submission?.hostPath).toBe(join(dir, "script.ts"));
    expect(submission?.scriptSha256).toBe(sha256Hex(Buffer.from(SOURCE, "utf8")));
    // 产物哈希 ≠ 源哈希:档案契约复算的是产物,两者混用会让每份档都读成 mismatch。
    expect(submission?.productSha256).not.toBe(submission?.scriptSha256);
    expect(submission?.productSha256).toBe(
      sha256Hex(Buffer.from(`// compiled from ${SOURCE}\n`, "utf8")),
    );
    expect(submission?.tscVersion).toBe("7.0.2");
    expect(submission?.observationsPath).toBe("/workspace/.observations/1.md");
    expect(submission?.observationsFile).toBe("observed-r1-round-2.jsonl");
  });
});

describe("快照即提交:两份字节在跑之前落定", () => {
  it("快照落进既有命名族,且**等于评估时**的工作区字节", async () => {
    const root = installRoot();
    const dir = workspace(SOURCE);
    const service = createEvaluateService(depsOf({ root }));
    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 2 });
    const observationsFile = candidateObservationsFile("r1", 2);

    const archiveDir = join(root, "archive", "alpha");
    // 源码快照 == 评估那一刻的 /workspace/script.ts。
    expect(readFileSync(join(archiveDir, candidateSourceFile(observationsFile)), "utf8")).toBe(
      SOURCE,
    );
    // 产物快照 == 这次编译出来的那份字节(摘要与提交身份一致)。
    expect(sha256Hex(readFileSync(join(archiveDir, candidateScriptFile(observationsFile))))).toBe(
      outcome.submission?.productSha256,
    );

    // 会话结束后的改动不影响快照:模型评完之后改坏文件,成绩仍是那一版。
    writeFileSync(join(dir, "script.ts"), "改坏了\n", "utf8");
    expect(readFileSync(join(archiveDir, candidateSourceFile(observationsFile)), "utf8")).toBe(
      SOURCE,
    );
  });

  it("编译用的字节 == 快照的字节:编译期间工作区被改写也不会串", async () => {
    // 模型写 `evaluate &` 再改 `script.ts`:编译器跑着的时候工作区已经换了另一份字节。
    // 分两次读(先读去编译、之后再拷一份快照)会把第二份字节当成本次提交,而产物来自第一份。
    const root = installRoot();
    const dir = workspace(SOURCE);
    let compiledInput = "";
    const compileWhileRewriting: CompileFn = (options) => {
      compiledInput = options.source;
      // 编译要几秒,这期间模型的写句柄真的可以动手。
      writeFileSync(join(dir, "script.ts"), "改过了\n", "utf8");
      return compileOk(options);
    };
    const service = createEvaluateService(depsOf({ root, compile: compileWhileRewriting }));
    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 2 });
    expect(outcome.exitCode).toBe(0);

    const observationsFile = candidateObservationsFile("r1", 2);
    const snapshot = readFileSync(
      join(root, "archive", "alpha", candidateSourceFile(observationsFile)),
    );
    // 快照 == 喂给编译器的那段字节 == `scriptSha256` 说的那一份。
    expect(snapshot.equals(Buffer.from(compiledInput, "utf8"))).toBe(true);
    expect(sha256Hex(snapshot)).toBe(outcome.submission?.scriptSha256);
    // 反面证据:工作区里已经是另一份了(否则这条用例证明不了「不串」)。
    expect(readFileSync(join(dir, "script.ts"), "utf8")).toBe("改过了\n");
  });

  it("同一步重复提交是可读的拒绝(不升级成 infra,不覆盖既有证据)", async () => {
    const root = installRoot();
    const dir = workspace(SOURCE);
    const service = createEvaluateService(depsOf({ root }));
    const first = await service({ workspaceDir: dir, call: 1, limit: 3, step: 2 });
    expect(first.submission).toBeDefined();

    // 同一块 bash 里连叫两次:第二次是一次**模型侧**的重复提交,回一条话说清楚。
    const second = await service({ workspaceDir: dir, call: 2, limit: 3, step: 2 });
    expect(second.exitCode).toBe(1);
    expect(second.submission).toBeUndefined();
    expect(second.stderr).toContain("已经评过一次了");
    // 被拒的一次同样是「一次调用」：次数照样回显（R48 盯的是每一次）。这一次是第 2 次。
    expect(second.stderr).toContain("已用 1/3");
    expect(second.consumesQuota).toBe(false);
    // 既有那份证据没有被改掉(快照仍是第一次评的那份字节)。
    expect(
      readFileSync(
        join(root, "archive", "alpha", candidateSourceFile(candidateObservationsFile("r1", 2))),
        "utf8",
      ),
    ).toBe(SOURCE);
  });
});

describe("观测外置:stdout = 头条 + 对差表 + 一行导航", () => {
  it("首行是头条(总分 + 名次积分平均 + 第 N/3 次),逐场明细留在观测文件里", async () => {
    const dir = workspace(SOURCE);
    const calls: Array<{ artifactPath: string; observationsPath: string }> = [];
    const service = createEvaluateService(depsOf({ trial: completeGridTrial({ calls }) }));

    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });
    const stdout = outcome.stdout;

    // ── 首行 = 可读的头条 ──
    //
    // 夹具的终局事实是「四方并列第一」→ 每场 1.5 分 × 整张网格场数，均分 1.50。
    // 「第 1/3 次」也在这一行：旧文案里没有任何次数信息，模型剩一次额度时不知道（R48）。
    const matches = TRIAL_MATCHES_PER_CANDIDATE;
    expect(stdout.split("\n")[0]).toBe(
      `evaluate:总分 ${String(1.5 * matches)} (均 1.50/${String(matches)}场) 第 1/3 次；` +
        `预算未触限（${String(matches)}/${String(matches)} 场）`,
    );
    // 「通过」这个与成绩混淆的判定词不再出现（spec 要求换成「预算未触限」）。
    expect(stdout).not.toContain("通过");
    // 紧凑对差表在:表头只写一次,八行数据;第一次评测没有对照物 → Δ积分那一列写 `—`。
    expect(stdout).toContain("座位/图");
    expect(stdout.match(/^ {2}\d\/[a-z-]+ +/gmu)).toHaveLength(12);
    expect(stdout.match(/—$/gmu)).toHaveLength(12);
    // 逐场一行**现在真的在回执里**(每场一行紧凑写法),而最差三场的三栏明细仍不在。
    expect(stdout.match(/^逐场 #\d{2} /gmu)).toHaveLength(matches);
    expect(stdout).not.toMatch(/^- 第 \d+ 个对局/mu);
    const nav = stdout.trimEnd().split("\n").at(-1) ?? "";
    expect(nav).toContain("/workspace/.observations/1.md");
    // 文件里只剩第三节与尾注:导航要指得到那一节,而不能再把已经进回执的节也说一遍。
    expect(nav).toContain("三、最差三场");
    expect(nav).toContain("尾注");
    expect(nav).toContain("sed -n");
    // 体量口径:常驻观测压在 1k token 量级(这里按字符给一个宽松上限)。
    expect(stdout.length).toBeLessThan(2_000);

    // 观测原料进档案(报告侧从这份字节复算),派生视图进工作区。
    expect(
      readFileSync(calls[0]?.observationsPath ?? "", "utf8")
        .trimEnd()
        .split("\n"),
    ).toHaveLength(TRIAL_MATCHES_PER_CANDIDATE);
    const view = readFileSync(join(dir, ".observations", "1.md"), "utf8");
    expect(view).toContain("二、逐场一行");
    expect(view).toContain("三、最差三场");
    // 对差表三栏的口径在尾注里(它从回执的括注搬到了这份文件),回执那边一个字不留。
    expect(view).toContain("Δ积分 = 本次评测该格的平均名次积分");
    // 派生视图不进档案:它在工作区,不在 archive/<slug>/ 下。
    expect(existsSync(join(calls[0]?.observationsPath ?? "", "..", "1.md"))).toBe(false);
  });

  it("范围声明说清「这份回执已含什么」:不必为了判这一版回读观测文件", async () => {
    // 真档里模型两次评测之后各花**两步**去读观测文件(`sed -n '/^二、/,/^三、/p' …`),
    // 而它想要的「这 32 场具体打成什么样」**已经在回执里**。所以回执自己要说这件事。
    //
    // 判据只说**真的在**的那三样(总分、对差表、逐场一行):写「已含三节」就是撒谎
    // (最差三场的三栏正文不在 stdout 上,那条断言就在上面一条用例里)。
    const dir = workspace(SOURCE);
    const service = createEvaluateService(depsOf({ trial: completeGridTrial({ calls: [] }) }));

    const stdout = (await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 })).stdout;
    const scopeLine = stdout.split("\n")[1] ?? "";

    // 声明的「已含」里有三样，而文件那一侧只剩最差三场。
    expect(scopeLine).toContain("本回执已含总分");
    expect(scopeLine).toContain("一、对差表");
    expect(scopeLine).toContain("二、逐场一行");
    expect(scopeLine).toContain("不必回读观测文件");
    expect(scopeLine).toContain("三、最差三场");
    // **不撒谎**:不许说「逐场一行在文件里」(它已经进回执了),也不许声称回执含了最差三场。
    expect(scopeLine).not.toContain("二、逐场一行与三、最差三场");
    expect(scopeLine).not.toContain("已含三节");
    // 它排在头条与对差表之间:模型读第二行就知道「到这里就够了」。
    const lines = stdout.split("\n");
    const scopeAt = lines.findIndex((line) => line.includes("本回执已含总分"));
    expect(lines[0]).toContain("总分");
    expect(scopeAt).toBe(1);
    expect(lines.slice(2).some((line) => line.startsWith("  座位/图"))).toBe(true);
  });

  it("只剩最后一次时,回显改口成祈使:不再只说「第 3/3 次」", async () => {
    // 真档（第二轮 71 条请求）里模型能读对「第 N/3 次」，但它把额度当储蓄：最后 32 轮零
    // evaluate，8 次 write 白烧 73,869 token（占总量 50.9%）。它缺的不是读数，是「现在就用」
    // 这条带后果的命令。所以只剩一次时回显必须直说「现在不用就作废」，而不是让模型自己减分母。
    const dir = workspace(SOURCE);
    const service = createEvaluateService(depsOf({ trial: completeGridTrial({ calls: [] }) }));

    // 还剩两次：只有读数，没有临期那句（「每天都要占一行上下文」的判据在这里）。
    const second = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });
    expect(second.stdout).toContain("第 1/3 次");
    expect(second.stdout).not.toContain("最后一次机会");
    expect(second.stdout).not.toContain("现在不用就作废");

    // 只剩最后一次：读数与祈使同时在。
    const last = await service({ workspaceDir: dir, call: 2, limit: 3, step: 3 });
    expect(last.stdout).toContain("第 2/3 次");
    expect(last.stdout).toContain("最后一次机会");
    expect(last.stdout).toContain("现在不用就作废");

    // 这一发就是最后一次：那句话换成「用完就作废」。
    const final = await service({ workspaceDir: dir, call: 3, limit: 3, step: 5 });
    expect(final.stdout).toContain("这是最后一次机会");
    expect(final.stdout).toContain("再调会被直接拒");
  });

  it("编译不过如实报告已用额度，不消耗剩余机会", async () => {
    // 一次**尝试**就是一次调用（dispatcher 的计数在调用之前），所以「最后一次机会」不能只在
    // 成功回显里——真档里那个会话的最后几轮恰恰全是失败与被拒。
    const dir = workspace(SOURCE);
    const service = createEvaluateService(
      depsOf({ trial: completeGridTrial(), compile: compileFail }),
    );
    const outcome = await service({ workspaceDir: dir, call: 2, limit: 3, step: 1 });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("已用 1/3");
    expect(outcome.consumesQuota).toBe(false);
  });

  it("第二次评测的对差表带与上一次同一格的变化", async () => {
    const dir = workspace(SOURCE);
    const service = createEvaluateService(depsOf());

    const first = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });
    const second = await service({ workspaceDir: dir, call: 2, limit: 3, step: 3 });

    // 第一次评测没有对照物:Δ积分那一列八行都写 `—`(不写 0,也不留空)。
    expect(first.stdout.match(/—$/gmu)).toHaveLength(12);
    expect(first.stdout).not.toMatch(/\+0\.00$/gmu);
    // 第二次:八格都带带符号的变化量。
    expect(second.stdout.match(/[+-]\d+\.\d\d$/gmu)).toHaveLength(12);
    expect(
      readFileSync(join(dir, ".observations", "2.md"), "utf8").match(/Δ平均名次积分 [+-]/g),
    ).toHaveLength(12);
  });
});

describe("五档回显的前缀是同一个词:`evaluate:`(不带空格)", () => {
  /**
   * 五档:成功、拦下、缺场、编译不过、同一步重复提交。
   *
   * 一档带空格、四档不带时,模型扫一眼读到的「同一件事」有两种写法;更要紧的是它按前缀
   * 切行(`grep '^evaluate:'` / `sed -n '/^evaluate:/p'`)时会漏掉一半档。这不是排版洁癖——
   * 回显是模型唯一的读通道,前缀的写法就是它的列分隔符。
   */
  it("成功 / 拦下 / 缺场 / 编译不过 / 重复提交都用 `evaluate:` 起头", async () => {
    const prefixOf = (text: string): string =>
      text.split("\n")[0]?.slice(0, "evaluate:".length) ?? "";
    const success = await createEvaluateService(depsOf())({
      workspaceDir: workspace(SOURCE),
      call: 1,
      limit: 3,
      step: 1,
    });
    const blocked = await createEvaluateService(
      depsOf({
        trial: completeGridTrial({ passed: false, stdout: "试跑未通过：第 3 场。\n" }),
      }),
    )({ workspaceDir: workspace(SOURCE), call: 1, limit: 3, step: 1 });
    const incomplete = await createEvaluateService(
      depsOf({ trial: completeGridTrial({ matches: 28 }) }),
    )({ workspaceDir: workspace(SOURCE), call: 1, limit: 3, step: 1 });
    const compileFailed = await createEvaluateService(depsOf({ compile: compileFail }))({
      workspaceDir: workspace("x\n"),
      call: 1,
      limit: 3,
      step: 1,
    });
    // 同一跑、同一步评两次:第二次是那条「已经评过一次了」的拒绝。
    const root = installRoot();
    const dir = workspace(SOURCE);
    const repeatService = createEvaluateService(depsOf({ root }));
    await repeatService({ workspaceDir: dir, call: 1, limit: 3, step: 2 });
    const repeated = await repeatService({ workspaceDir: dir, call: 2, limit: 3, step: 2 });

    for (const outcome of [success, blocked, incomplete, compileFailed, repeated]) {
      const text = outcome.stdout !== "" ? outcome.stdout : outcome.stderr;
      expect(prefixOf(text), text.split("\n")[0]).toBe("evaluate:");
      // 反面:带空格那种写法一个都不许出现。
      expect(text).not.toContain("evaluate: ");
    }
  });
});

describe("完整性:缺场的网格不产出候选", () => {
  it("少写几行就不产出候选,并把缺了哪几场说给模型听", async () => {
    const dir = workspace(SOURCE);
    const shortOf = 4;
    const service = createEvaluateService(
      depsOf({ trial: completeGridTrial({ matches: TRIAL_MATCHES_PER_CANDIDATE - shortOf }) }),
    );

    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.submission).toBeUndefined();
    expect(outcome.stderr).toContain("试跑观测不完整");
    // 缺的是最后四场，按两位编号点名。
    for (
      let index = TRIAL_MATCHES_PER_CANDIDATE - shortOf;
      index < TRIAL_MATCHES_PER_CANDIDATE;
      index += 1
    )
      expect(outcome.stderr).toContain(`#${String(index).padStart(2, "0")}`);
    // 一行都没跑到的场次一个不补零:明细仍然落盘(导航指得到它),但候选不会出现。
    expect(outcome.stderr).toContain("/workspace/.observations/1.md");
  });

  it("试跑没落盘时同样不产出候选(观测文件缺了不等于零分)", async () => {
    const dir = workspace(SOURCE);
    const service = createEvaluateService(
      depsOf({ trial: completeGridTrial({ writeEvidence: false }) }),
    );

    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });
    expect(outcome.submission).toBeUndefined();
    expect(outcome.stderr).toContain("试跑没有写观测文件");
  });
});

describe("空状态:第一次跑这个席位不是异常", () => {
  it("`archive/<slug>/` 根本不存在时 `evaluate` 照跑:空目录就是「一次都没评过」", async () => {
    // 新 worktree / 干净克隆 / 第一次跑这个席位的真形状:存档目录不存在。
    // 「没有历史」是正常状态,不是错误——把它抛出来会把一次正常的首次评测变成 infra。
    const root = installRoot();
    expect(existsSync(join(root, "archive"))).toBe(false);
    const dir = workspace(SOURCE);
    const service = createEvaluateService(depsOf({ root }));

    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.submission).toBeDefined();
    // 跑完就把目录建出来并落下候选证据族（首次评测的产物与第二次同一形状）。
    expect(existsSync(join(root, "archive", "alpha"))).toBe(true);
  });

  it("同一跑在空目录上清旁挂产物是空操作,不抛", () => {
    // 失败会话的清理在 `finally` 里无条件调；目录不在时它只能是空操作。
    const root = installRoot();
    expect(existsSync(join(root, "archive", "alpha"))).toBe(false);
    expect(() => discardCandidateArtifacts({ root, model: "alpha", runId: "r1" })).not.toThrow();
  });
});

describe("拒绝语义:不白花一次信息机会", () => {
  it("没有 `/workspace/script.ts` 时不跑试跑,也不落候选快照", async () => {
    const root = installRoot();
    const dir = workspace();
    const calls: Array<{ artifactPath: string; observationsPath: string }> = [];
    const service = createEvaluateService(depsOf({ root, trial: completeGridTrial({ calls }) }));

    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("/workspace/script.ts 不存在");
    expect(outcome.submission).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(existsSync(join(root, "archive"))).toBe(false);
  });

  it("编译不过时不跑试跑,并把最前面的诊断交回去(先修再提交)", async () => {
    const dir = workspace("x\n");
    const calls: Array<{ artifactPath: string; observationsPath: string }> = [];
    const service = createEvaluateService(
      depsOf({ trial: completeGridTrial({ calls }), compile: compileFail }),
    );

    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr).toContain("编译不过");
    expect(outcome.stderr).toContain("error TS1005");
    expect(outcome.submission).toBeUndefined();
    expect(calls).toHaveLength(0);
    // 观测目录也不该被建出来:那会让「没评过」看起来像「评过」。
    expect(existsSync(join(dir, ".observations"))).toBe(false);
  });

  it("预算触限(拦下)跑满一场不少,但不产出候选", async () => {
    const dir = workspace(SOURCE);
    const service = createEvaluateService(
      depsOf({
        trial: completeGridTrial({
          passed: false,
          stdout: "试跑未通过：第 3 场第 7 tick 触发预算超限。\n",
        }),
      }),
    );

    const outcome = await service({ workspaceDir: dir, call: 1, limit: 3, step: 1 });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.submission).toBeUndefined();
    expect(outcome.stdout).toContain("evaluate:拦下 · 试跑未通过");
    // 拦下那一档同样带头条与次数:一次尝试就是一次调用,额度在那里也在走。
    expect(outcome.stdout).toContain("第 1/3 次");
    // 本服务自己的判定词里不出现「通过」：拦下那一行引的是试跑入口的原话（「试跑未通过：…」），
    // 那句话与 probe 的越线档逐字同源，不算我们的判定词；我们要拆掉的是 `evaluate:通过(N/N 场)`
    // 那种「跑完了 = 通过」的混淆。
    expect(outcome.stdout).not.toContain("evaluate:通过");
    expect(outcome.stdout.trimStart().startsWith("evaluate:拦下")).toBe(true);
    // 拦下的那一次同样给紧凑对差表:模型要看见「拦下时这张网格长什么样」。
    expect(outcome.stdout).toContain("座位/图");
    expect(outcome.stdout.match(/^ {2}\d\/[a-z-]+ +/gmu)).toHaveLength(12);
  });
});

describe("基础设施:计划是网格的身份", () => {
  it("步号必须是正整数(候选证据族不能无名落盘)", async () => {
    // 类型上 `step` 已经必填;这一条拦的是契约外的调用(0 / NaN)。
    const dir = workspace(SOURCE);
    const service = createEvaluateService(depsOf());
    await expect(service({ workspaceDir: dir, call: 1, limit: 3, step: 0 })).rejects.toThrow(
      /正整数/,
    );
  });

  it("试跑子进程抛错原样上抛(计划重建不符 / 入口异常都是 infra)", async () => {
    const dir = workspace(SOURCE);
    mkdirSync(join(dir, ".observations"), { recursive: true });
    const service = createEvaluateService(
      depsOf({
        trial: () => {
          throw new Error("试跑子进程异常退出（码 2，观测 …）：预期试跑计划与现场事实不符");
        },
      }),
    );
    await expect(service({ workspaceDir: dir, call: 1, limit: 3, step: 1 })).rejects.toThrow(
      /计划/,
    );
  });
});

describe("失败清理:按名字认出自己那一族", () => {
  it("四份旁挂产物都算自己的;别的 runId、前缀串与三件套都不算", () => {
    const names = candidateArtifactFiles(candidateObservationsFile("r1", 3));
    // 观测原料 + 源快照 + 产物快照 + 网格汇总:少写一份就是一条残留。
    expect(names).toHaveLength(4);
    for (const name of names) expect(isCandidateArtifactOf(name, "r1")).toBe(true);

    // 不是自己的:三件套目录名、失败记录、别的跑的字节。
    for (const name of [
      "r1",
      "failed-r1.json",
      ...candidateArtifactFiles(candidateObservationsFile("r2", 3)),
    ]) {
      expect(isCandidateArtifactOf(name, "r1")).toBe(false);
    }
    // 前缀串不是自己:`r1-round-2` 那一跑的档不该被 `r1` 的清掉。
    expect(isCandidateArtifactOf(candidateObservationsFile("r1-round-2", 3), "r1")).toBe(false);
  });
});
