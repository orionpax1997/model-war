/**
 * 流水线冒烟验证:`.github/workflows/*.yml` 必须只调命名脚本,且两条链的成员与规格一致。
 *
 * ── 断言对象是「yaml 里的事实」,不是某段实现 ──
 * 这一层的验收是「改错即红的冒烟验证」。这里只做两件事:把真实 workflow 文本喂给
 * `ci-workflows.ts` 的纯函数,断言它对每个 `run:` 步的判决为「干净」;再把「主链成员」
 * 「夜间硬门禁」「夜间观测项」这三份清单与 workflow 文本对齐。
 *
 * ── 反例与位置纪律 ──
 * 照 `gates.test.ts` 的反例形态:先给纯函数喂一份**好**的 workflow 断言它绿,再喂两份**坏**的
 * (直调 `node` 入口 / 引用不存在的脚本)断言它红,最后给夜间链抽掉一道硬门禁断言成员立即不符。
 * 反例不落文件、不 spawn 进程——被断言的是纯函数本身,所以一份坏文本就够把它弄红。
 *
 * 它归 `unit` project(默认 `test` 的一条),因此主链的 `pnpm run test` 自己就会跑它:
 * fast.yml 改了却没过这条,快链当场红。
 */

import { existsSync, readFileSync } from "node:fs";

import { expect, it } from "vitest";

import {
  artifactNameViolations,
  checkStepArgs,
  checkoutFetchDepth,
  evaluateSinceExpression,
  extractRunCommands,
  hardGateScripts,
  matrixLegs,
  namedScripts,
  observationalScripts,
  runStepViolations,
} from "./ci-workflows.ts";
import { manifest, repoRoot } from "./gates-harness.ts";

const scripts = new Set(Object.keys(manifest().scripts));

const workflowText = (name: string): string =>
  readFileSync(`${repoRoot}.github/workflows/${name}`, "utf8");

const fast = workflowText("fast.yml");
const nightly = workflowText("nightly.yml");

/**
 * **链本身不在这里展开**:这里只钉 CI 调哪个命名脚本,不复述 `scope/check.ts` 的 `FULL_CHAIN`。
 * 曾经这里写的是 `["quick","gate:types","test"]`,那等于把 `verify` 的两条腿在 yaml 与测试里
 * 各展开一次:给 `verify` 加一条腿,CI 与这条断言都不会跟。
 */
/** 主流水线的收口只有一个名字:CI 与本地跑的是同一条命令。 */
const FAST_MEMBERS = ["check"] as const;

/** 夜间硬门禁:任一红 = 夜间链红。 `mutate:*` 在这里而不是观测项,因为它是棘轮(ADR-0026):
 * 不设绝对阈值,但「同一分片比入库基线低」是退化,退化即红。 */
const NIGHTLY_HARD_GATES = [
  "verify:wide",
  "test:gates",
  "test:slow",
  "test:mutation",
  "gate:selfproof",
  "gate:cross-process",
  "gate:limits",
  "gate:budget:recheck",
  "verify:kernel",
  "mutate:engine:processor",
] as const;

/** 夜间观测项:只落盘不设红线,红不阻断(ADR-0026 的棘轮只管 `mutate:*`)。 */
const NIGHTLY_OBSERVATIONS = ["observe:scan"] as const;

const sorted = (values: readonly string[]): readonly string[] => [...values].sort();

// ── 只调命名脚本:两条链的每个 run 步都合法 ──────────────────────────────────

it("主与夜间流水线只调命名脚本,引用的脚本都在 package.json.scripts 里", () => {
  for (const [name, text] of [
    ["fast.yml", fast],
    ["nightly.yml", nightly],
  ] as const) {
    const violations = runStepViolations(text, scripts);
    expect(violations, `${name} 里出现非命名脚本命令:\n${violations.join("\n")}`).toEqual([]);
  }
});

it("反例:直调 node 入口的 workflow 会被判红", () => {
  const bad = [
    "jobs:",
    "  x:",
    "    steps:",
    "      - name: 直调入口",
    "        run: node packages/tools/src/gate/run-no-float-gate.ts",
    "",
  ].join("\n");
  const violations = runStepViolations(bad, scripts);
  expect(violations.length).toBeGreaterThan(0);
  expect(violations.join("\n")).toContain("直调入口");
});

it("反例:引用不存在脚本的 workflow 会被判红", () => {
  const bad = ["jobs:", "  x:", "    steps:", "      - run: pnpm run does-not-exist", ""].join(
    "\n",
  );
  const violations = runStepViolations(bad, scripts);
  expect(violations.join("\n")).toContain("引用了不存在的脚本:pnpm run does-not-exist");
});

it("反例:裸 pnpm exec 调工具也会被判红", () => {
  const bad = ["jobs:", "  x:", "    steps:", "      - run: pnpm exec vitest run", ""].join("\n");
  expect(runStepViolations(bad, scripts).length).toBeGreaterThan(0);
});

it("正例:一份只调命名脚本的最小 workflow 判绿", () => {
  const good = [
    "jobs:",
    "  x:",
    "    steps:",
    "      - run: pnpm install --frozen-lockfile",
    "      - run: pnpm run quick",
    "",
  ].join("\n");
  expect(runStepViolations(good, scripts)).toEqual([]);
});

// ── 成员清单:主链 / 夜间硬门禁 / 夜间观测项 ─────────────────────────────────

it("主链成员 = `check --full` 一条", () => {
  expect(sorted(namedScripts(fast))).toEqual(sorted(FAST_MEMBERS));
  // 成员清单本身也钉住:往 FAST_MEMBERS 里加一条腿,CI 就与本地分叉(收口只有一条命令)。
  expect([...FAST_MEMBERS]).toEqual(["check"]);
  // YAML 调用 `check --full`，不展开它的执行链。
  expect(fast).toContain("pnpm run check -- --full");
});

it("主链只有一个执行步,且它就是 `pnpm run check -- --full <基准>`", () => {
  // 装依赖那步不算"执行项目代码":除此之外,跑什么全部由那一条命名脚本决定。
  // 两个 step 的实际作用是「一眼看出哪类挂了」,代价却是链定义在 yaml 里再展开一份
  // (hld §2.2.7:CI 失败等价于命名脚本失败)。
  // 尾部那个 `$SINCE` 是同一 step 的 env(见下面的"基线比哪个对象"),不是第二个档位。
  const steps = extractRunCommands(fast).filter((command) => !command.startsWith("pnpm install"));
  expect(steps).toEqual(["pnpm run check -- --full $SINCE"]);
});

// ── 基准比的是哪个对象:PR 对着它的 base 分支 ────────────────────────────────

/**
 * **PR 上的改动半径必须对着 base 分支算,而不是对着 `main`。**
 *
 * 这一条盯的是一个没有红信号的东西:基准比错了仍然会跑、仍然会绿或红,但红在的地方与本 PR
 * 无关。实测过一次:base 分支比 `main` 多 41 个提交,那些"已经合过的历史"被算成这个 PR 的改动,
 * 半径从两族变成 `test:gates, test:slow, test:all`(239s),并红在一条只在 nightly 跑的门禁上。
 *
 * 所以断言的不是 yaml 的写法,而是**实参**:把那个事件代进去,看 `check` 真的收到什么。
 * 基线来自 `github.base_ref`——换一个 base 分支,实参跟着变;写死某个分支名就解不出实参。
 */
it("PR 上 check 收到 `--since=origin/<base>`;push 上不传,退回 check.ts 的默认基准", () => {
  expect(
    checkStepArgs({ yaml: fast, event: "pull_request", baseRef: "feature/script-naming" }),
  ).toEqual(["--full", "--since=origin/feature/script-naming"]);
  // 基线是算出来的,不是写死的:换一个 base_ref,实参逐字跟着换。
  expect(checkStepArgs({ yaml: fast, event: "pull_request", baseRef: "main" })).toEqual([
    "--full",
    "--since=origin/main",
  ]);
  // 合入 `main` 时没有 base_ref:空值是一个**消失的词**,不是一个空参数——`check` 退回默认值。
  expect(checkStepArgs({ yaml: fast, event: "push", baseRef: "main" })).toEqual(["--full"]);
});

// ── 实参怎么变成基准:命令行赢过一切,默认值只住在 check.ts ─────────────────

/**
 * 这一族盯的是**两个真源打架**的形状:它不报错、不红,只是比错了对象。
 *
 * CI 实测过的原样:命令行 `pnpm run check -- --full --since=origin/feature/script-naming`,
 * 展开成 `node …/check.ts --since=main -- --full --since=origin/feature/script-naming`——
 * `package.json` 的脚本写死了一份 `--since=main`(第二个真源),而当时的 `parseArgs` 是
 * `argv.find(...)`,**第一个命中就赢**。于是 PR 对着 `main` 算半径(41 个提交),并红在与本 PR
 * 无关的门禁上。三层缺陷叠在一起:脚本里那份默认值、`find` 的取值方向、`pnpm … -- …` 递进来的 `--`。
 *
 * 所以三条一起钉住。默认基准(`HEAD`:只比工作区)只有**一个**家:`check.ts` 的 `parseArgs`。
 */
it("`check` 脚本里不写基准:默认值只住在 check.ts 一处", () => {
  expect(manifest().scripts.check, "check 脚本不见了").toBeDefined();
  expect(
    manifest().scripts.check,
    "check 脚本里又写了一份基准——命令行传进来的 `--since` 会被它压住(第二个真源)",
  ).not.toContain("--since");
});

it("`parseArgs`:命令行是显式覆盖,最后一个赢;`--` 不参与解析;空值退回默认基准", async () => {
  const { parseArgs } = await import("./scope/check.ts");

  // 1. 正常形态:两个开关各自生效。
  expect(parseArgs(["--full", "--since=origin/x"])).toEqual({
    since: "origin/x",
    print: false,
    full: true,
  });

  // 2. 重复出现时**后者赢**。`find`(第一个赢)正是 CI 上那次错误的形状。
  expect(parseArgs(["--since=a", "--since=b"]).since).toBe("b");
  // 两种来源同时在场(脚本里的旧写法 + 命令行)时,命令行仍然赢。
  expect(
    parseArgs(["--since=main", "--", "--full", "--since=origin/feature/script-naming"]).since,
  ).toBe("origin/feature/script-naming");

  // 3. `pnpm run check -- --full` 会把分隔符自己递进来:它不算参数,不影响后面的解析。
  expect(parseArgs(["--", "--full"]).full).toBe(true);
  expect(parseArgs(["--", "--full", "--since=origin/x"])).toEqual({
    since: "origin/x",
    print: false,
    full: true,
  });

  // 4. 空 `--since=` 退回默认值,不解析成空串(空串会让 `git` 以别的错红,而不是退回默认基准)。
  expect(parseArgs(["--since="]).since).toBe("HEAD");
  // 5. 不传 `--since` 就是默认基准(`HEAD`:只比工作区)。CI 的 push 形态靠的就是这一条。
  expect(parseArgs(["--full"]).since).toBe("HEAD");
});

/**
 * `--` 是**分隔符**,不是参数:它自己会进 argv(`pnpm run check -- --full`),而从解析的角度
 * 它应该完全不存在。
 *
 * 上面那条已经钉住「它不吞掉后面的开关」。这里补的是另一半:**它自己不造出一项,也不改变
 * 任何一项**。两条路径绕开的写法各自都是一个真缺陷:
 *
 * - 不过滤它而逐项判 `startsWith("--")`:它会被当成一个未知开关,而现在未知开关是静默忽略的——
 *   下一个真的开关跟着被忽略也不会有人发现。
 * - 把它当成「后面的都算位置参数」的 POSIX 分隔符:那会把它后面的 `--full`/`--since` 全当成
 *   位置参数,于是 `check -- --full` 真的退化成不跑 full。
 */
it("`parseArgs`:`--` 是分隔符不是参数——它自己不造出一项,也不改变任何一项", async () => {
  const { parseArgs } = await import("./scope/check.ts");

  // 1. 它不吞掉后面的东西,也不影响默认基准。
  expect(parseArgs(["--", "--full"])).toEqual({ since: "HEAD", print: false, full: true });
  // 2. 加在中间:与根本没写它**逐项相等**(比的是整份 `Options`;上面那条只比了 `full`,
  //    这里把 `since` / `print` / `full` 三项一起钉住)。
  expect(parseArgs(["--since=abc", "--", "--full"])).toEqual(parseArgs(["--since=abc", "--full"]));
  // 3. 单独一个 `--`:与不传参数逐项相等(它没造出一项)。
  expect(parseArgs(["--"])).toEqual(parseArgs([]));
  // 4. 它**不会**被当成 `--since` 的值:空 `--since=` 退默认基准,而它旁边的 `--` 不能被
  //    读成那个值——那会让 `git diff` 拿到一个不存在的 ref,报错落在与本次改动无关的位置。
  expect(parseArgs(["--since=", "--"]).since).toBe("HEAD");
  expect(parseArgs(["--since=", "--"]).since).not.toBe("--");
});

/**
 * push 到 `main` 的形态要**走完整条路**才算证明:`$SINCE` 为空 → shell 里消失的词 →
 * `check` 收到 `--full` → `parseArgs` 给出默认基准。分段断言(`$SINCE` 为空是一个消失的词、
 * 不传 `--since` 得到默认基准)各自绿、接起来却可能错——接起来的这一步就是这里要的。
 */
it("push 形态(`$SINCE` 为空)端到端得到默认基准 `HEAD`", async () => {
  const { parseArgs } = await import("./scope/check.ts");
  const pushArgs = checkStepArgs({ yaml: fast, event: "push", baseRef: "main" });
  expect(pushArgs, "push 形态的实参解不出来").toBeDefined();
  // `pnpm run check -- …` 会把分隔符递给脚本,所以这里也带着它。
  expect(parseArgs([...(pushArgs ?? []), "--"]).since).toBe("HEAD");
});

it("反例:把 base 写死成某个分支名,表达式就认不出来(红而不是静默用错基准)", () => {
  const hardcoded = fast.replace(
    "format('--since=origin/{0}', github.base_ref)",
    "'--since=origin/main'",
  );
  expect(hardcoded, "替换没命中:fast.yml 的表达式被改写了").not.toBe(fast);
  expect(
    checkStepArgs({ yaml: hardcoded, event: "pull_request", baseRef: "feature/x" }),
    "写死分支名的表达式居然解出了实参",
  ).toBeUndefined();
  // 纯函数层的反例:认不出的形态给 `undefined`,认得出的非 PR 事件给空串(两者不同)。
  expect(
    evaluateSinceExpression("${{ github.base_ref }}", { event: "pull_request", baseRef: "x" }),
  ).toBeUndefined();
});

it("反例:`$SINCE` 没在同一步的 env 里声明 → 解不出实参(那一截会静默消失)", () => {
  const dropped = fast.replace(/^\s*env:\n\s*SINCE: .*\n/mu, "");
  expect(dropped, "替换没命中:env 块被改写了").not.toBe(fast);
  expect(checkStepArgs({ yaml: dropped, event: "pull_request", baseRef: "main" })).toBeUndefined();
});

// ── Checkout 深度:`check` 的基准能不能算出来的前提 ──────────────────────────

/**
 * 为什么这条必须盯着:`check` 的一切从 `main` 与 HEAD 的**共同祖先**算起。
 *
 * CI 在 `pull_request` 上检的是 detached 的 merge ref——本地没有 `main`(只有 `origin/main`);
 * 而默认的 `fetch-depth: 1` 又只有一条截断的历史。两条叠在一起,`check` 在 CI 上以
 * `MergeBaseError` 红在最后一步,而**本地永远绿**:本机有本地 `main`、有完整历史。
 * 它是一个只在 CI 上复现、拿掉一行 yaml 就回来、而且没有任何其它断言看得见的洞——
 * 所以拉历史的深度必须是钉住的事实,而不是「看起来写下过」。
 */
it("主链 Checkout 拉全历史:fetch-depth: 0(`check` 算共同祖先的前提)", () => {
  expect(checkoutFetchDepth(fast), "fast.yml 的 Checkout 步必须写 fetch-depth: 0").toBe(0);
});

it("反例:checkout 缺 fetch-depth 或写成浅深度时,判据立即不符", () => {
  const step = (body: readonly string[]): string =>
    ["jobs:", "  x:", "    steps:", "      - name: Checkout", "        uses: actions/checkout@v7"]
      .concat(body)
      .concat(["", "      - name: Next", "        run: pnpm run quick", ""])
      .join("\n");

  // 没写这个键:默认就是 1。这正是 CI 红过的那一版 yaml。
  expect(checkoutFetchDepth(step([]))).toBeUndefined();
  expect(checkoutFetchDepth(step(["        with:", "          fetch-depth: 1"]))).toBe(1);
  // 深度只从 checkout 自己那一步读:后面 step 里的同名键不算。
  expect(
    checkoutFetchDepth(
      step([
        "        with:",
        "          fetch-depth: 0",
        "      - name: Other",
        "        with:",
        "          fetch-depth: 1",
      ]),
    ),
  ).toBe(0);
  // 连 checkout 步都没有:同样是 undefined,不许默认为「已经拉全了」。
  expect(checkoutFetchDepth(["jobs:", "  x:", "    steps:", ""].join("\n"))).toBeUndefined();
});

it("`check --full` 是默认计划的超集:默认要门禁自测时,收口一定补上它", async () => {
  const { FULL_CHAIN, runsFor } = await import("./scope/check.ts");
  const { decide } = await import("./scope/change-radius.ts");
  const { fullPlan } = await import("./scope/plan.ts");
  const { workspacesOf } = await import("./scope/build-outputs.ts");

  const scripts = manifest().scripts;
  const workspaces = workspacesOf(repoRoot);
  // 实测过的洞:改 `packages/tools`(图选不到的那一块)让默认 `check` 选中 `test:gates`(166s),
  // 而它不在 `FULL_CHAIN` 里。这里取一个映射不出 `-t` 模式的文件,收口补的必须是**整族**。
  const runs = runsFor({
    scripts,
    decision: decide({
      paths: ["packages/tools/src/gates-harness.ts"],
      workspaces,
      exists: () => true,
    }),
  });
  expect(runs.map((item) => item.kind)).toContain("gates");

  const plan = fullPlan({ scripts, chain: FULL_CHAIN, runs });
  expect(plan.chain).toEqual([...FULL_CHAIN]);
  // 收口比默认更严格的前提:链漏掉的那一族必须进 extras,而不是被静默丢掉。
  expect(plan.extras.length).toBeGreaterThan(0);
  expect(plan.extras).toContainEqual({ kind: "gates", patterns: [] });
});

it("`check --full` 的收口链就是主流水线那一串,且每个名字都真实存在", async () => {
  const { DEBT_PATH, FULL_CHAIN } = await import("./scope/check.ts");

  // 链的家在 `check.ts` 的 `FULL_CHAIN`:yaml 只出现 `check`,名字不在这里再抄一份。
  expect(FULL_CHAIN.length).toBeGreaterThan(0);
  for (const script of FULL_CHAIN) {
    expect(scripts.has(script), `FULL_CHAIN 里有不存在的脚本:${script}`).toBe(true);
  }
  expect(sorted(FULL_CHAIN)).toEqual(sorted(["verify", "gate:types"]));

  // 债务表必须在仓库根,且判据指向它——两处名字对不上时,红的方向是"agent 找不到出路"。
  expect(existsSync(`${repoRoot}/${DEBT_PATH}`)).toBe(true);
  expect(fast).toContain("--full");
});

it("夜间链硬门禁齐全,观测项恰为 scan", () => {
  expect(sorted(hardGateScripts(nightly))).toEqual(sorted(NIGHTLY_HARD_GATES));
  expect(sorted(observationalScripts(nightly))).toEqual(sorted(NIGHTLY_OBSERVATIONS));

  // 矩阵里点名的每个脚本都必须真实存在,否则夜间腿会以「脚本不存在」起手失败。
  for (const leg of matrixLegs(nightly)) {
    expect(scripts.has(leg.script), `夜间矩阵引用了不存在的脚本:${leg.script}`).toBe(true);
  }
});

// ── 产物名 ───────────────────────────────────────────────────────────────────

/** 夜间链的产物名模板(`github.run_number` 用固定假值代入即可:判据只看字符面与唯一性)。 */
const nightlyArtifactNames = (yaml: string): readonly string[] =>
  matrixLegs(yaml).map((leg) => `nightly-${leg.slug}-42`);

it("夜间链产物名合法且唯一(upload-artifact 不许冒号等字符,同名直接失败)", () => {
  // 一共十一条腿，十一份产物:名字字符面与唯一性都靠 slug 承担。
  expect(nightlyArtifactNames(nightly)).toHaveLength(11);
  expect(artifactNameViolations(nightlyArtifactNames(nightly))).toEqual([]);
  // 产物名只能取 slug:一旦有人改回 `matrix.script`,上传步会以非法字符失败。
  expect(nightly).not.toContain("nightly-${{ matrix.script }}");
});

it("反例:拿脚本名直接拼产物名会被判红", () => {
  expect(artifactNameViolations(["nightly-test:gates-42"])[0]).toContain("test:gates");
  expect(artifactNameViolations(["nightly-scan-42", "nightly-scan-42"])[0]).toContain("重复");
});

it("反例:夜间链抽掉一道硬门禁,成员清单立即不符", () => {
  const tampered = nightly.replace(
    '          - { script: "gate:limits", slug: "gate-limits", advisory: false, timeout: 60 }\n',
    "",
  );
  expect(sorted(hardGateScripts(tampered))).not.toEqual(sorted(NIGHTLY_HARD_GATES));
});

// ── 观测项只落盘不阻断,但红要留痕 ───────────────────────────────────────────

it("夜间链:观测项走 step 级 continue-on-error,且 outcome 写进产物", () => {
  // job 级 continue-on-error 会把红吞成 success;这里必须是矩阵项级表达式(step 级)。
  expect(nightly).toContain("continue-on-error: ${{ matrix.advisory }}");
  // fail-fast: false 是硬要求,否则第一条红会取消还在排队的观测项。
  expect(nightly).toContain("fail-fast: false");
  // 读 outcome 而不是 conclusion:continue-on-error 下 conclusion 恒为 success。
  expect(nightly).toContain("${{ steps.run.outcome }}");
  // 产物:门禁红了也传(if: always())。
  expect(nightly).toContain("if: always()");
  expect(nightly).toContain("uses: actions/upload-artifact@");
});

// ── 触发与权限 ───────────────────────────────────────────────────────────────

it("主链按 PR 与合入 main 触发,不挂定时", () => {
  expect(fast).toContain("pull_request:");
  expect(fast).toContain("push:");
  expect(fast).toContain("branches: [main]");
  expect(fast).toContain("workflow_dispatch:");
  expect(fast).not.toContain("schedule:");
});

it("夜间链按 cron(UTC)与手动触发", () => {
  expect(nightly).toContain("schedule:");
  expect(nightly).toContain("cron:");
  expect(nightly).toContain("workflow_dispatch:");
  expect(nightly).not.toContain("pull_request:");
});

it("两条链都用最小权限,且不出现任何凭证引用", () => {
  for (const [name, text] of [
    ["fast.yml", fast],
    ["nightly.yml", nightly],
  ] as const) {
    expect(text, `${name} 缺少最小权限声明`).toContain("permissions:");
    expect(text, `${name} 缺少 contents: read`).toContain("contents: read");
    // 「CI 无凭证」唯一可执行的检验:workflow 里 grep 不到 secrets.*
    expect(text, `${name} 里出现了凭证引用`).not.toContain("secrets.");
  }
});
