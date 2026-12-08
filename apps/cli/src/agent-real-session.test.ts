/**
 * 一场**真会话**的端到端验证:`bwrap` 真起进程、档案真落盘、真装载得进。
 *
 * ── 为什么不做成「打真模型」的用例 ──
 *
 * 打真模型要凭证与网络,而凭证不进版本库(`models.yaml` 被 gitignore)。那种用例在 CI 里
 * 只有两条路:skip(等于没有)或常红(等于噪声)。所以这里换掉的只有**模型**那一端:
 * `stubClient` 回一段固定的动作序列,其余——沙箱隔离、单步墙钟、fd 3 通道、宿主服务、
 * 冻结期编译与静态校验、档案组装与装载——全部是真实现。
 *
 * 这正是票面允许的那条替代:「有凭证缺失时用 `stubClient` + 真 bwrap 的形态验证『档案写得
 * 出来、装载得进』——但必须真跑一次 bwrap,不许全程假执行器」。
 *
 * ── 它为什么不在常跑链上 ──
 *
 * 它要非特权 user namespace 与系统装的 `bubblewrap`,而常跑链(`pnpm run test`)不装。
 * 收进 `unit` 的后果是两种处方混成一条红:全量门禁红了到底是提交内容有问题,还是这台机器
 * 没装 bwrap(与 `verify:kernel` 那条隔离门禁同一条理由)。所以它归 vitest 的 `sandbox`
 * project,入口是命名脚本 `pnpm run verify:kernel`(先跑隔离那四件事,再跑这一条)。
 *
 * 同一套断言在 unit 里有一份**假执行器**版本(`apps/cli/src/agent-session-archive.test.ts`):
 * 沙箱只负责「命令跑在哪一层进程里」,而 `check` / `evaluate` 的答案、编译、校验、落档都不
 * 经过它。两份一起看才是完整的:「每轮编辑循环里能通」与「真隔离里也能通」。
 *
 * ── 它证明什么、不证明什么 ──
 *
 * 证明:一条从「模型说要做什么」到「盘上有一份可装载的 v3 档案」的路是通的,而且中间每一站
 * 都是真的(隔离、通道、编译、校验、装载器)。
 * 不证明:模型行为。那是模型的属性,不是管线的属性(已把这句话写进「等价这件事的
 * 能力边界」)。
 *
 * ── 判据是「装载器不红」 ──
 *
 * `readArchiveReports` 是读侧的入口:它对 v3 形状、候选关系、文件字节哈希逐条校验。它读得出来
 * 就说明这份档**自洽**:身份字段成套、轮数等于过程记录条数、候选的旁挂文件真的在且哈希对得
 * 上、起止 prompt 条数符合公式。
 */

import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, expect, it } from "vitest";
import {
  ARCHIVE_SCHEMA_VERSION,
  RULESET_VERSION,
  TRIAL_MATCHES_PER_CANDIDATE,
  type ArchiveMeta,
} from "@model-war/schema";
import { readArchiveReports } from "@model-war/runner";

import { HARNESS_DIGEST, HARNESS_VERSION, generateOneModel } from "@model-war/gen";
import type { ModelConfig } from "@model-war/gen";
import { completeGridTrial, gridPlanFixture, stubClient, toolCall } from "@model-war/gen";

/** 一次 `bash` 工具调用(参数是原始 JSON 字符串,与渠道形状同构)。 */
const bashOf = (command: string) => toolCall("bash", JSON.stringify({ command }));

/** 一次不收参数的工具调用(`check` / `probe` / `evaluate` / `finish`)。 */
const toolOf = (name: string) => toolCall(name, "{}");

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

const scratch = mkdtempSync(join(tmpdir(), "modelwar-real-session-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * 造一个能给**真沙箱**用的安装根。
 *
 * `bwrap` 只把两棵子树 bind 进沙箱(入库 rootfs 的 `bin/` 与 `contract/`),所以这里需要的是
 * 宿主侧的安装面:规则集(`check` 服务读体积上限)、符号链接回仓库的依赖(冻结期要跑真 tsc
 * 与真静态校验器)。
 */
const mkRoot = (): string => {
  const root = mkdtempSync(join(scratch, "root-"));
  for (const relative of ["node_modules", "packages"])
    symlinkSync(join(repoRoot, relative), join(root, relative), "dir");
  writeFileSync(
    join(root, "tsconfig.scripts.json"),
    readFileSync(join(repoRoot, "tsconfig.scripts.json")),
  );
  mkdirSync(join(root, "rulesets"), { recursive: true });
  writeFileSync(
    join(root, "rulesets", `${RULESET_VERSION}.json`),
    readFileSync(join(repoRoot, `rulesets/${RULESET_VERSION}.json`)),
  );
  return root;
};

const configOf = (): ModelConfig => ({
  slug: "alpha",
  endpointFamily: "chat-completions",
  baseUrl: "https://example.invalid/v1",
  modelId: "vendor/alpha",
  credentialEnvVar: "TEST_KEY",
  channelId: "test-channel",
  contextLength: 100_000,
});

it("真 bwrap 的一场会话:写出可装载的 v3 档案", { timeout: 180_000 }, async () => {
  const root = mkRoot();
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });

  // 五步:起手式(`cp`,首条消息写的就是它) → 跑一个 `for … done` 的批量读 → check → evaluate → 收工。
  // 第 2 步是有意加的:它是 hy4-flash 报废整场会话的那个形状(收尾 `done` 曾被当哨兵切掉)。
  // 每一步都是一次真的 `sandbox.run`。用 `cp` 而不是 heredoc 是有意的:那是模型真正会照做的第一步,
  // 它曾因 rootfs 里没有 `cp` 而以 `exit 127` 白费一步。
  const model = stubClient([
    bashOf("cp /contract/examples/minimal.ts /workspace/script.ts"),
    // 真 bwrap 下跑一个 `for … do … done`:它必须整条命令串跑完(退出码 0),而不是被切成半截。
    bashOf('for f in /contract/api.md /contract/rules.md; do\n  wc -l "$f"\ndone'),
    toolOf("check"),
    toolOf("evaluate"),
    toolOf("finish"),
  ]);

  const outcome = await generateOneModel(
    {
      root,
      runId: "r-real",
      agentPrompt: { user: "任务:在 /workspace 写 script.ts", system: "协议:每一步一个动作块" },
      createClient: () => model,
      workspaceDir,
      // 时钟取当下:会话墙钟 = 起点 + 1800s。
      now: () => new Date(),
      // 试跑桩:这条用例验的是「真 bwrap + 真通道 + 真档案」,网格本身由 `gen-cli.test.ts`
      // 那一侧在真 CLI 子进程里验。桩写的是**形状真实**的一整张网格(32 行观测 + 旁挂汇总),
      // 于是「有候选 → 成功档 → 报告读得出候选」这一整条链在真沙箱下走过一遍(票 05 残余风险 3:
      // `freezeFromCandidate` 在真 bwrap 下没走过)。
      trial: completeGridTrial(),
      trialPlan: () => gridPlanFixture(),
    },
    configOf(),
  );

  expect(outcome.kind).toBe("frozen");
  const meta = JSON.parse(
    readFileSync(join(root, "archive/alpha/r-real/meta.json"), "utf8"),
  ) as ArchiveMeta;

  // ── 身份与形状 ──
  expect(meta.archiveSchemaVersion).toBe(ARCHIVE_SCHEMA_VERSION);
  expect(meta.harnessVersion).toBe(HARNESS_VERSION);
  expect(meta.harnessDigest).toBe(HARNESS_DIGEST);
  expect(meta.contextLength).toBe(100_000);
  expect(meta.termination).toBe("done");
  expect(meta.atStep).toBe(5);

  // ── 步 = 一次模型调用;五步里第四步那次 evaluate 产出一个候选 ──
  expect(meta.steps).toHaveLength(5);
  expect(meta.protocolRounds).toBe(5);
  expect(meta.prompts).toHaveLength(1);
  // `check` 是独立一档:新世界里没有一次 `bash -c` 跑过它。
  expect(meta.steps?.map((step) => step.action.kind)).toEqual([
    "bash",
    "bash",
    "check",
    "evaluate",
    "done",
  ]);

  // ── 真沙箱里跑出来的东西真的在:起手式那步的退出码是 0,check 那步有 tsc 版本 ──
  expect(meta.steps?.[0]?.exitCode).toBe(0);
  // 契约里的那份骸骨真的被拷到了工作区:这是「沙箱里能 `cp`」的现场证据。
  expect(readFileSync(join(workspaceDir, "script.ts"), "utf8")).toBe(
    readFileSync(join(repoRoot, "docs/rules-v3/examples/minimal.ts"), "utf8"),
  );
  // 第 2 步的 `for … do … done` 整块跑完了:退出码 0,两行 `wc -l` 都在,没有语法错误。
  // 这正是旧实现里报废整场会话的那一格(`bash -c` 拿到半截块 → exit 2)。
  expect(meta.steps?.[1]?.action.kind).toBe("bash");
  expect(meta.steps?.[1]?.exitCode).toBe(0);
  expect(meta.steps?.[1]?.stderr).toBe("");
  expect(meta.steps?.[1]?.stdout).toContain("/contract/api.md");
  // 命令自己的两行 `wc -l` 必须原样在前;其后可以跟着预算读数那一行(每一小步都由 loop 缀上,
  // 它不是命令的输出,所以这里只钉「命令那两行还在最前」,不钉总行数。
  const batchLines = meta.steps?.[1]?.stdout.trim().split("\n") ?? [];
  expect(batchLines.slice(0, 2)).toEqual([
    expect.stringMatching(/^\d+ \/contract\/api\.md$/u),
    expect.stringMatching(/^\d+ \/contract\/rules\.md$/u),
  ]);
  expect(meta.steps?.[2]?.stdout).toContain("类型检查通过");
  // 结果侧证据:check 那一步带着契约侧的规则标签(通过时是空集合)。
  expect(meta.steps?.[2]?.result).toBeUndefined();
  // evaluate 那一步真的产出了观测出口(紧凑对差表 + 一行路径)。
  expect(meta.steps?.[3]?.stdout).toContain("座位/图");
  expect(meta.steps?.[3]?.stdout).toContain("/workspace/.observations/1.md");

  // ── 候选的旁挂快照真的在盘上,哈希对得上 ──
  expect(meta.optimization).toMatchObject({ version: 3 });
  const optimization = meta.optimization as unknown as {
    candidates: {
      step: number;
      scriptFile: string;
      observationsFile: string;
      scriptSha256: string;
      score: { countedMatches: number };
    }[];
  };
  // 候选条数 1..3:这次只评了一次。
  expect(optimization.candidates).toHaveLength(1);
  const candidate = optimization.candidates[0]!;
  expect(candidate.step).toBe(4);
  const candidateBytes = readFileSync(join(root, "archive/alpha", candidate.scriptFile));
  expect(candidateBytes.byteLength).toBeGreaterThan(0);
  // 候选条目的 `scriptSha256` 是**产物**字节的哈希(报告侧复算的就是它)。
  expect(createHash("sha256").update(candidateBytes).digest("hex")).toBe(candidate.scriptSha256);
  // 冻结的三件套就是胜者(这里只有一个候选 = 末位候选)的那份产物字节。
  expect(meta.scriptSha256).toBe(candidate.scriptSha256);
  expect(readFileSync(join(root, "archive/alpha/r-real/script.js")).equals(candidateBytes)).toBe(
    true,
  );
  expect(readFileSync(join(root, "archive/alpha/r-real/script.ts"), "utf8")).toBe(
    readFileSync(join(root, "archive/alpha", `${candidate.observationsFile}.candidate.ts`), "utf8"),
  );
  // 成绩取的是网格汇总那一份(32 场的分母),不是某个局部读数。
  expect(candidate.score.countedMatches).toBe(TRIAL_MATCHES_PER_CANDIDATE);

  // ── 装载器读得出来:这一步才是「可装载」的判据 ──
  const [report] = readArchiveReports(root);
  expect(report?.protocolRounds).toBe(5);
  expect(report?.rounds).toHaveLength(5);
  // 报告侧认得出这个候选:字节哈希对得上、观测行数等于计划场数(32)。
  expect(report?.kind).toBe("success");
  // 只有一个候选:它既是首候选也是末候选(没有 selection 时胜者取末位)。
  expect(report?.intermediateCandidates).toHaveLength(0);
  expect(report?.initialCandidate?.scriptFile).toBe(candidate.scriptFile);
  expect(report?.initialCandidate?.scriptState).toBe("verified");
  expect(report?.initialCandidate?.observations.state).toBe("recorded");
  expect(report?.initialCandidate?.observations.observedMatches).toBe(TRIAL_MATCHES_PER_CANDIDATE);
  expect(report?.finalCandidate?.scriptFile).toBe(candidate.scriptFile);
  expect(report?.frozenCandidate?.scriptFile).toBe(candidate.scriptFile);
  // 报告侧也认得出这张网格给出的分数(它读的就是候选条目里的那一格)。
  expect(report?.initialCandidate?.score?.countedMatches).toBe(TRIAL_MATCHES_PER_CANDIDATE);
});

it(
  "真 bwrap 的一场零候选会话:落成同形失败档,装载器同样读得出来",
  { timeout: 180_000 },
  async () => {
    const root = mkRoot();
    const workspaceDir = join(root, "ws");
    mkdirSync(workspaceDir, { recursive: true });

    // 只 done、不 evaluate:一个候选都没有(「失败 = 一个候选都没有」)。
    const model = stubClient([bashOf("ls /contract"), toolOf("finish")]);

    const outcome = await generateOneModel(
      {
        root,
        runId: "r-real-fail",
        agentPrompt: { user: "任务:在 /workspace 写 script.ts", system: "协议:每一步一个动作块" },
        createClient: () => model,
        workspaceDir,
        now: () => new Date(),
        trial: completeGridTrial(),
        trialPlan: () => gridPlanFixture(),
      },
      configOf(),
    );

    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    // 失败档与成功档**同键集合**:过程记录、身份、终止原因都在。
    expect(outcome.agent.steps).toHaveLength(2);
    expect(outcome.agent.termination).toBe("done");
    expect(outcome.agent.atStep).toBe(2);
    expect(outcome.failure.prompts).toEqual([]);

    // 第一步真的跑在沙箱里:`ls /contract` 列出了契约目录那四个文件。
    expect(outcome.agent.steps[0]?.stdout).toContain("README.md");
    expect(outcome.agent.steps[0]?.exitCode).toBe(0);
    // 发布不变量:「失败只写 failed-<runId>.json」。这一场连失败记录都没写
    // (`generateOneModel` 不收口),所以目录该是空的。
    expect(readdirSync(join(root, "archive/alpha"))).toEqual([]);
  },
);

it(
  "服务调用不占单步墙钟:慢评测不会被 124 杀掉,这一步照旧产出候选",
  { timeout: 180_000 },
  async () => {
    // :「服务调用不受单步约束,只受总墙钟约束」。一次真网格实测约 75 s,叠上模型自己
    // 写脚本的时间就会撞上 `DEFAULT_STEP_WALL_CLOCK_MS`;票 08 的真会话里那一步就是这样拿到
    // `exitCode: 124` 的,而观测原料与网格汇总已经落盘——会话留下半个提交。
    const root = mkRoot();
    const workspaceDir = join(root, "ws");
    mkdirSync(workspaceDir, { recursive: true });

    const model = stubClient([
      bashOf("cp /contract/examples/minimal.ts /workspace/script.ts"),
      toolOf("evaluate"),
      toolOf("finish"),
    ]);
    const grid = completeGridTrial();
    const outcome = await generateOneModel(
      {
        root,
        runId: "r-slow-evaluate",
        agentPrompt: { user: "任务:在 /workspace 写 script.ts", system: "协议:每一步一个动作块" },
        createClient: () => model,
        workspaceDir,
        now: () => new Date(),
        // 单步额度压到 1 s,而宿主服务要跑 4 s:只有「服务在途时冻结单步墙钟」才会不超时。
        stepWallClockMs: 1_000,
        trial: async (request) => {
          // ── 这 4 秒必须**事件循环还在走** ──
          //
          // 判据是「服务在途时那 1 s 的单步墙钟停表」。要让它**确定**成立,计时器就得有机会
          // 到期:上一版这里用 `Atomics.wait` 阻塞宿主 4 s,而阻塞期间 `setTimeout` 本来就不跑,
          // 于是「不超时」与「停表」是同一件事的两种解释——那条用例验的是竞态,不是机制。
          //
          // `await` 一段真等待才是服务在途的样子:沙箱里那一步阻塞在 fd 3 上等一行响应,宿主
          // 侧的计时器照常走表。旧实现(不 pause)在这 4 s 里会被 1 s 的额度杀掉,退出码变 124,
          // 下面的 `exitCode === 0` 当场红;新实现整段停表,准点续上还有 1 s。
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          return grid(request);
        },
        trialPlan: () => gridPlanFixture(),
      },
      configOf(),
    );

    expect(outcome.kind).toBe("frozen");
    const meta = JSON.parse(
      readFileSync(join(root, "archive/alpha/r-slow-evaluate/meta.json"), "utf8"),
    ) as ArchiveMeta;
    // 那一步没被墙钟杀掉:退出码是命令自己的,输出是这次真评测的出口。
    expect(meta.steps?.[1]?.exitCode).toBe(0);
    expect(meta.steps?.[1]?.stdout).toContain("/workspace/.observations/1.md");
    expect(meta.steps?.[1]?.action).toEqual({ kind: "evaluate" });
    // 半个提交的反面:这一次评测的候选真的进了档案。
    const candidates = (meta.optimization as unknown as { candidates: { step: number }[] })
      .candidates;
    expect(candidates.map((candidate) => candidate.step)).toEqual([2]);
  },
);

/**
 * 真 bwrap 下的**分段回显**:一条命令串里哪一处失败,模型读得到。
 *
 * ── 判据落在档案里那份 stderr 上 ──
 *
 * `meta.steps[n].stderr` 就是模型当时读到的那串字节(生成侧截断后原样落盘),所以断言它等于断言
 * 「模型看得见」。整条链四站(命令 → 沙箱 → 回显 → 档案)都被走一遍。
 *
 * ── 为什么不与 `packages/gen/src/agent/sandbox/segment.test.ts` 合并 ──
 *
 * 那一半跑在宿主 `/bin/bash` 上(`unit` project),判的是 **shell 语义**;这一半在真 bwrap
 * 里跑(`sandbox` project),判的是 **那两段文本真的被交付进了沙箱并且回得来**:argv 顺序、
 * 两段位置参数、以及 fd 3 在 `--tmpfs /` 下仍然可写(分段行就是往那里写的)。任一环断了只有这一半会红。
 */
it("真 bwrap 的分段回显:洗白的失败被点名,尾链 grep 不冤前段", { timeout: 180_000 }, async () => {
  const root = mkRoot();
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir, { recursive: true });

  const model = stubClient([
    // ① `;` 串:前一段失败、后一段成功 → 整串 0(被洗白),而前一段被点名。
    bashOf("grep -q 不存在的针 /contract/README.md; echo 后段照跑"),
    // ② `&&` 串:先把可编译的骨架放进 workspace(`evaluate` 要编译得过才有候选),再让尾链 grep 落空。
    bashOf("cp /contract/examples/minimal.ts /workspace/script.ts"),
    bashOf("printf 'y\\n' >> /workspace/note.txt && grep -n 不存在的针 /workspace/note.txt"),
    // ③ heredoc:正文里的 `false` 只是文本,整段一个退出码,不产生分段行。
    bashOf(
      'cat > /workspace/out.txt <<"EOF"\nfalse\ngrep -q needle\nEOF\nwc -l < /workspace/out.txt',
    ),
    toolOf("evaluate"),
    toolOf("finish"),
  ]);

  const outcome = await generateOneModel(
    {
      root,
      runId: "r-segment",
      agentPrompt: { user: "任务:在 /workspace 写 script.ts", system: "协议:每一步一个动作块" },
      createClient: () => model,
      workspaceDir,
      now: () => new Date(),
      trial: completeGridTrial(),
      trialPlan: () => gridPlanFixture(),
    },
    configOf(),
  );

  expect(outcome.kind).toBe("frozen");
  const meta = JSON.parse(
    readFileSync(join(root, "archive/alpha/r-segment/meta.json"), "utf8"),
  ) as ArchiveMeta;
  const [washed, copy, tail, heredoc] = meta.steps ?? [];

  // ① 整串 0(被洗白),而那一处失败照样在 stderr 里。
  expect(washed?.exitCode).toBe(0);
  expect(washed?.stdout).toContain("后段照跑");
  expect(washed?.stderr).toContain("[分段] 第 1 处失败");
  expect(washed?.stderr).toContain("退 1");
  expect(washed?.stderr).toContain("整串退出码 0");

  // ② 整串 1,点名的是链尾 grep;前一个 printf 不在失败名单里(它成了)。
  expect(copy?.exitCode, "骨架拷贝是后面几步的前提").toBe(0);
  expect(tail?.exitCode).toBe(1);
  expect(tail?.stderr).toContain("(grep -n 不存在的针 /workspace/note.txt)");
  expect(tail?.stderr).not.toContain("printf");

  // ③ heredoc 整段跑完:退出码 0、两行在、没有分段行。
  expect(heredoc?.exitCode).toBe(0);
  expect(heredoc?.stdout.trim().split("\n")[0]).toBe("2");
  expect(heredoc?.stderr).not.toContain("[分段]");
});
