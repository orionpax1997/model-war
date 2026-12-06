/**
 * `probe` 服务:读 `/workspace/script.ts` → 编译 → 跑完整计划的前 N 场 → 回三档文案。
 *
 * ── 这里钉的是服务的**契约**,不是网格 ──
 *
 * 真网格是整张网格的真对局,那是门禁/慢速测试的量级。执行器那一层由
 * `apps/cli/src/trial/grid.test.ts` 用缩小网格覆盖,三档文案由 `trial.test.ts` 覆盖;
 * 这里只钉服务自己那四条:**跑的是同一份计划的哪一段**、**计划对象有没有被动过**、
 * **两处拒绝不白花一次信息机会**、**产物不留痕**。
 *
 * ── 判据 5(计划不变)落在这一格 ──
 *
 * 计划由 `deps.plan()` 给——与 `evaluate` 是**同一个闭包**。探针只读它取覆盖场数的上界,
 * 一个字节都不改;`planSha256` 前后相等是那件事的读数面。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";
import { PROBE_MATCH_LIMIT, TRIAL_MATCHES_PER_CANDIDATE, type TrialPlan } from "@model-war/schema";

import { gridPlanFixture } from "../../trial-plan.fixture.js";
import { createProbeService, type ProbeServiceDeps } from "./probe-service.js";
import type { CompileFn } from "./check-service.js";

const scratch: string[] = [];

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SOURCE = "export function onTick(): void {}\n";

/** 一个工作区:`source` 缺席即「模型还没写 script.ts」。 */
const workspace = (source?: string): string => {
  const dir = tempDir("model-war-probe-test-");
  if (source !== undefined) writeFileSync(join(dir, "script.ts"), source, "utf8");
  return dir;
};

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

const plan = gridPlanFixture();

/** 探针执行缝的桩:记下每次调用,回一段"充裕"档文案。 */
const recordingProbe = (calls: Array<{ artifactPath: string; matchLimit: number }>) => () => {
  return (request: { readonly artifactPath: string; readonly matchLimit: number }) => {
    calls.push({ artifactPath: request.artifactPath, matchLimit: request.matchLimit });
    return {
      passed: true,
      stdout: "probe：前 8 场跑完。最坏读数：事件 120/500（上限的 24%，未越线）。\n",
    };
  };
};

const depsOf = (overrides: Partial<ProbeServiceDeps> = {}): ProbeServiceDeps => {
  const calls: Array<{ artifactPath: string; matchLimit: number }> = [];
  return {
    root: tempDir("model-war-probe-root-"),
    model: "alpha",
    plan: () => plan,
    probe: recordingProbe(calls)(),
    compile: compileOk,
    ...overrides,
  };
};

it("跑的是**完整计划的前缀**:matchLimit 取 PROBE_MATCH_LIMIT,不是计划的全部场数", async () => {
  const calls: Array<{ artifactPath: string; matchLimit: number }> = [];
  const service = createProbeService(depsOf({ probe: recordingProbe(calls)() }));
  const outcome = await service({ workspaceDir: workspace(SOURCE), call: 1, limit: 5 });
  expect(outcome.exitCode).toBe(0);
  expect(outcome.isError).toBeUndefined();
  expect(calls).toHaveLength(1);
  expect(calls[0]?.matchLimit).toBe(PROBE_MATCH_LIMIT);
  // 计划是整张网格,而探针只要前缀:`min(PROBE_MATCH_LIMIT, matches.length)` 的两边都在验。
  expect(plan.matches.length).toBe(TRIAL_MATCHES_PER_CANDIDATE);
});

it("判据 5（计划不变）：探针前后 `evaluate` 用的计划 `planSha256` 相等", async () => {
  // 同一个闭包(与 pipeline 的 `planOf:` 同形):探针跑完之后 evaluate 拿到的还是同一份对象。
  let built: TrialPlan | undefined;
  const planOf = (): TrialPlan => {
    built ??= gridPlanFixture();
    return built;
  };
  const service = createProbeService(depsOf({ plan: planOf, probe: recordingProbe([])() }));
  const before = planOf().planSha256;
  await service({ workspaceDir: workspace(SOURCE), call: 1, limit: 5 });
  const after = planOf().planSha256;
  expect(after).toBe(before);
  // 而且探针没把计划换成一个裁剪过的:场数还是整张网格。
  expect(planOf().matches).toHaveLength(TRIAL_MATCHES_PER_CANDIDATE);
});

it("计划比探针前缀少时取计划场数(不越界、也不补场)", async () => {
  const shortPlan: TrialPlan = {
    ...plan,
    matches: plan.matches.slice(0, 3),
    matchesPerCandidate: 3,
  };
  const calls: Array<{ artifactPath: string; matchLimit: number }> = [];
  const service = createProbeService(
    depsOf({ plan: () => shortPlan, probe: recordingProbe(calls)() }),
  );
  await service({ workspaceDir: workspace(SOURCE), call: 1, limit: 5 });
  expect(calls[0]?.matchLimit).toBe(3);
});

it("没有 `/workspace/script.ts` → 不编译、不跑,回一句可读的拒绝", async () => {
  const calls: Array<{ artifactPath: string; matchLimit: number }> = [];
  const service = createProbeService(depsOf({ probe: recordingProbe(calls)() }));
  const outcome = await service({ workspaceDir: workspace(), call: 2, limit: 5 });
  expect(outcome.exitCode).toBe(1);
  expect(outcome.stderr).toContain("/workspace/script.ts 不存在");
  // 被拒的一次同样是「一次调用」：次数照样回显（R48 盯的是每一次）。
  expect(outcome.stderr).toContain("第 2/5 次探针");
  expect(calls).toHaveLength(0);
});

it("编译不过 → 不跑,回最前面的几条 tsc 诊断(先用 check 修掉),而且这一发不算额度", async () => {
  const calls: Array<{ artifactPath: string; matchLimit: number }> = [];
  const service = createProbeService(
    depsOf({ probe: recordingProbe(calls)(), compile: compileFail }),
  );
  const outcome = await service({ workspaceDir: workspace("x\n"), call: 1, limit: 5 });
  expect(outcome.exitCode).toBe(1);
  expect(outcome.stderr).toContain("编译不过");
  expect(outcome.stderr).toContain("error TS1005");
  expect(calls).toHaveLength(0);
  // s17:编译不过白烧 1/5 额度。判据落在**外部可观察**的两处:
  // ① 回执自己说「这一发不算额度」——模型读到的就是这句话,而不是自己去减 N/M;
  // ② 服务交出 `consumesQuota: false`,dispatcher 据此把计数退回去(`dispatcher.test.ts`
  //    里那条「一次编译不过的 probe 之后额度读数仍是第 1/5 次」是同一个判据的另一半)。
  expect(outcome.stderr).toContain("这一发不算");
  expect(outcome.stderr).toContain("额度仍是 0/5 次已用");
  expect(outcome.consumesQuota).toBe(false);
});

it("算额度的那几档不写 `consumesQuota`:读数档 / 没有脚本 / 越线都照旧占一次", async () => {
  // 反方向:「退额度」只给编译不过这一个档。它的载体是**缺席**(算)而不是 `true`——服务只
  // 说得出「为什么这一发没真的探」时才声明,其余一律交给 dispatcher 的默认。
  const noChargeable = [
    await createProbeService(depsOf())({ workspaceDir: workspace(SOURCE), call: 1, limit: 5 }),
    await createProbeService(depsOf())({ workspaceDir: workspace(), call: 1, limit: 5 }),
    await createProbeService(
      depsOf({ probe: () => ({ passed: false, stdout: "probe：已经越线。\n" }) }),
    )({ workspaceDir: workspace(SOURCE), call: 1, limit: 5 }),
  ];
  for (const outcome of noChargeable) {
    expect(outcome.consumesQuota, "只有编译不过那一档才退额度").toBeUndefined();
  }
});

it("编译不过那一档的临期那句按「退过之后」的数算:不能把还剩两次说成只剩一次", async () => {
  // 这一发不花额度,所以「还剩几次」是 `limit - (call - 1)`。若拿退之前的 `call` 去问
  // `quotaLastChanceNote`,在边界上会多说一格——模型于是以为自己只剩最后一次,而它其实还有两次。
  // 取 call = 5, limit = 5:退过之后已用 4/5,读数应该是「额度只剩最后一次机会」。
  const service = createProbeService(depsOf({ compile: compileFail }));
  const boundary = await service({ workspaceDir: workspace("x\n"), call: 5, limit: 5 });
  expect(boundary.stderr).toContain("额度仍是 4/5 次已用");
  // 拿 5/5 去问会得到「这是最后一次机会,用完就作废(再调会被直接拒)」——那句话在这一档里是假话:
  // 这一发没花额度,下一发真探的才是最后一次。
  expect(boundary.stderr).not.toContain("用完就作废");
  expect(boundary.stderr).toContain("额度只剩最后一次机会");
});

it("越线(退出 1)不是 isError:它是一次跑完的工具调用,读数好坏在 stdout 里", async () => {
  const service = createProbeService(
    depsOf({
      probe: () => ({
        passed: false,
        stdout: "probe：前 8 场跑完。**已经越线**……\n",
      }),
    }),
  );
  const outcome = await service({ workspaceDir: workspace(SOURCE), call: 1, limit: 5 });
  expect(outcome.exitCode).toBe(1);
  expect(outcome.isError).toBeUndefined();
  expect(outcome.stdout).toContain("已经越线");
});

it("编译产物不留痕:探针不产出候选,临时目录跑完即删", async () => {
  const seen: string[] = [];
  const service = createProbeService(
    depsOf({
      probe: (request) => {
        seen.push(request.artifactPath);
        // 跑的那一刻产物在盘上(与真入口一致)。
        expect(readFileSync(request.artifactPath, "utf8")).toContain("compiled from");
        return { passed: true, stdout: "probe：充裕。\n" };
      },
    }),
  );
  await service({ workspaceDir: workspace(SOURCE), call: 1, limit: 5 });
  const artifact = seen[0];
  expect(artifact).toBeDefined();
  // 返回即删:再读同一路径是 ENOENT(探针没有"要留下的产物字节")。
  expect(() => readFileSync(artifact ?? "", "utf8")).toThrow(/ENOENT/u);
});

it("只剩最后一次时,拒绝档改口成祈使:不再只说「第 5/5 次探针」", async () => {
  // 与 `evaluate` 同口径(那一格的理由写在 `evaluate-service.ts` 的 `turnNote` 上):「第 N/M 次」
  // 是读数,它把「还剩几次」留给模型自己减,而真档里模型的减法是攒着。所以只剩一次时这一格
  // 要说清后果——那句话的真源在 `@model-war/schema` 的 `quota-note.ts`。
  const calls: Array<{ artifactPath: string; matchLimit: number }> = [];
  const service = createProbeService(depsOf({ probe: recordingProbe(calls)() }));

  // 还剩好几次:只有读数。
  const wide = await service({ workspaceDir: workspace(), call: 1, limit: 5 });
  expect(wide.stderr).toContain("第 1/5 次探针");
  expect(wide.stderr).not.toContain("最后一次机会");

  // 只剩最后一次:读数与祈使同时在。
  const last = await service({ workspaceDir: workspace(), call: 4, limit: 5 });
  expect(last.stderr).toContain("第 4/5 次探针");
  expect(last.stderr).toContain("最后一次机会");
  expect(last.stderr).toContain("现在不用就作废");
});

it("服务抛错不被吞掉(infra 由 dispatcher / pipeline 记,不在这里折成模型手滑)", async () => {
  const service = createProbeService(
    depsOf({
      probe: () => {
        throw new Error("装载面坏了");
      },
    }),
  );
  await expect(service({ workspaceDir: workspace(SOURCE), call: 1, limit: 5 })).rejects.toThrow(
    "装载面坏了",
  );
});
