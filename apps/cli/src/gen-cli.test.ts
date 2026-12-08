/**
 * CLI 接线冒烟(Testing Decisions 的既有缝:子进程 + 本地假端点)。
 *
 * spawn **打好的单文件 CLI 产物** `modelwar gen --config models.yaml --root <临时根>`,端点指向
 * `node:http` 起的**本地假服务**(回一个过得了 tsc + 静态校验的合法脚本),`.env` 写在临时根里提供
 * 假凭证;断言退出码 0 + `archive/<slug>/<runId>/` 三件套落地。
 *
 * ── 它归 `sandbox` project,不归 `unit` ──
 *
 * 它是**真沙箱**的端到端冒烟:bwrap 真起、真网格真跑,那要非特权 user namespace 与系统装的
 * bubblewrap,而常跑链(`pnpm run test`)不装。收进 `unit` 的后果与 `agent-real-session.test.ts`
 * 完全相同:「全量门禁红了」同时意味着「提交内容有问题」与「这台机器没装 bubblewrap」,两种处方
 * 混成一条红。所以它和那条真会话一起归 `sandbox`(`pnpm run verify:kernel` 的 `--project sandbox`)。
 *
 * 这条归属是**被内核探针抓出来的**(`vitest.kernel-guard.setup.ts` 落地后的第一例):在此之前它
 * 一直挂在 `unit` 上,而且靠 `it.skipIf(!archivePresent)` 让它在「没有冻档的机器」上静默 skip——
 * `archive/` 不入库,于是本机与 CI 两边都不报红,一条要内核能力的用例就这么藏住了。
 *
 * 那四份陪练 `script.js` 现在入库在 `apps/cli/src/fixtures/archive/`(逐字节副本,摘要钉的就是
 * 字节),`mkRoot` 只从那里取,所以本文件不再有任何 `skipIf`:在任何机器上两条都跑。
 *
 * ── 移走不等于丢掉覆盖 ──
 *
 * 拆开看它断言的四样东西,各自都有快链上的那一份:
 * - CLI 产物的 argv 与退出码约定:`cli.test.ts`(`gen --help` 列出的选项、缺 `--config` 非零退出)
 *   与 `packages/gen/src/run.test.ts`(`generateAndFreeze` 的解析、`--model` 选取、`.env` 加载);
 * - 「一次 evaluate 产出可装载档案 + 成功/失败两档」:`gen-archive.test.ts` 与
 *   `agent-session-archive.test.ts` 用**同一份** `withRealBash` 替身验同一条链;
 * - HTTP 适配器真的打了那个端点、带上了 Bearer 鉴权:`packages/gen/src/http/client.test.ts`
 *   直接对着假端点验;
 * - 真网格跑满:**本文件上面那两条**(真 bwrap + 真 CLI 子进程 + 真整张网格)。原来这条挂在
 *   `gate:gen-grid` 上,那条门禁已删除:它读 gitignored 的 `archive/`(干净克隆跑不起来)、桩停在
 *   代码块协议上(每轮被拒成 `no-tool-call`,kind=failed 却没人跑),又不在任何链上。
 * 本文件不可替代的那一样是「这四层同时在一条 CLI 进程里成立」——它仍然被验,只是在对的那条链上。
 *
 * ── 为什么不给子进程 CLI 注入假执行器 ──
 *
 * `withRealBash` 是 `import` 形态的替身,它换的是**本进程**那份 `sandbox` 对象;而本文件 spawn 的是
 * 打好的单文件产物,替身跟着打包进 bundle 意味着在生产 CLI 上开一个测试专用开关——那正是禁止项。
 * 另一条路是给子进程塞一个假 `bwrap`(把执行器换成 `/bin/bash` 的 shim),但那要自己重新实现
 * rootfs 挂载面与 fd 3 语义;一旦实现得与生产不同,这条冒烟就变成在验 shim 自己的正确性。
 *
 * ── 为什么用异步 `spawn` 而不是 `spawnSync` ──
 *
 * 假端点跑在**本进程**里:`spawnSync` 会阻塞本进程事件循环,子进程的请求就永远等不到响应(死锁)。
 * 所以这里 await 子进程退出的同时让事件循环继续转(端点才能应答)。
 *
 * ── 为什么不在这里再跑一次 `tsc -b` ──
 *
 * `vitest.global-setup.ts` 在任何测试模块加载前已把工作区包的 `dist/` 备齐,esbuild 才解析得到
 * `@model-war/gen` 的 `exports`。再补一次就是并发写同一份 dist——没有任何收益,只有竞态。
 */

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_TEST_CACHE_ROOT } from "./build-externals.js";
import { bundleCli } from "./bundle-cli.js";
import { CANDIDATE_SURVIVAL_FLOOR_TICKS, HARNESS_VERSION } from "@model-war/gen";
import {
  ARCHIVE_SCHEMA_VERSION,
  RULESET_VERSION,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_GRID_SUMMARY_SUFFIX,
  TRIAL_MATCHES_PER_CANDIDATE,
  TRIAL_SPARRING_LADDER,
} from "@model-war/schema";
import { afterAll, beforeAll, expect, it } from "vitest";

import { sparringScriptPathIn } from "./sparring-fixture.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const entry = fileURLToPath(new URL("./index.ts", import.meta.url));

/** 契约目录说明:首条消息全量内联的唯一那一条(正文留在 `/contract`,由模型自己读)。 */
const CONTRACT_INDEX = "# contract\n\n- rules.md:机制\n- api.md:接口\n";
/**
 * 一条「把脚本写进 /workspace」的工具调用。
 *
 * 走 heredoc:模型在沙箱里写文件的自然写法,也是常见的那一种(重定向 + heredoc)。
 * 写成 `bash` 的 `command` 而不是裸脚本正文,是 agent 形态与 one-shot 的分界线——裸正文不会
 * 被解析成任何动作。
 */
const writeScriptAction = (name: string, body: string): FakeToolCall => ({
  name,
  argumentsJson: JSON.stringify({ command: `cat > /workspace/script.ts <<'EOF'\n${body}EOF` }),
});

/** 一次不收参数的工具调用(`check` / `probe` / `evaluate` / `finish`)。 */
const toolAction = (name: string): FakeToolCall => ({ name, argumentsJson: "{}" });

/** 首条 `user` 的模板:两个占位符都得在,否则渲染器明确报错。 */
const AGENT_TEMPLATE = "{{contractIndex}}\n\n任务:\n\ncontract: {{contractDigest}}\n";
/** `system` 的模板:原样使用,不渲染。 */
const AGENT_SYSTEM_TEMPLATE = "# 协议:每一步一次工具调用\n\n恰好一次调用。\n";

/**
 * 冒烟里那份「模型写出来的」脚本(假服务的回文本)。
 *
 * ── 为什么不能是「过得了 tsc 却什么都不做」的最简桩 ──
 *
 * 一次 `evaluate` 走完之后还有**及格线**这一道:零战斗单位、八局全垫底、全部秒崩的候选一律
 * 拒收并落到失败档。夹具什么都不做,就必然把整场生成推到失败档,这条冒烟就再也验不到
 * 「有候选 → 成功档 → 三件套落地」那半条链。所以夹具必须是一版真能打的脚本。
 *
 * ── 为什么读基准脚本的字节,而不是再写一份 ──
 *
 * `benchmarks/cell-a-melee-pressure/script.ts`(爆兵压制)入库、参与 `gate:bench`、过得了参赛
 * 脚本的 strict 编译,而且真的会造近战、真的会开打。现场读它的字节而不是抄一份进来:抄本会和
 * 基准脚本漂移,而漂移的那一份只会以「及格线拒收」的形式在这里变红,看得人一头雾水。
 */
const SMOKE_SCRIPT = readFileSync(
  fileURLToPath(new URL("../../../benchmarks/cell-a-melee-pressure/script.ts", import.meta.url)),
  "utf8",
);

/**
 * 冒烟夹具的比赛长度(tick),从及格线的存活下限**现算**,不写成一个数。
 *
 * 及格线里那条「全部秒崩」读的是候选的存活窗口(等于 `min(存活, 比赛长度)`),所以比赛长度
 * 必须盖住下限——否则 8 局全是短局、再能打的脚本也会被拒,这条冒烟验的就不再是接线,
 * 变成了及格线自己。留 24 tick 余量:让「活到最后」的场次稳定落在下限之上,而不是卡在等号上。
 */
const SMOKE_TICK_LIMIT = CANDIDATE_SURVIVAL_FLOOR_TICKS + 24;

/**
 * 预算轨那两条用例的比赛长度:4 tick 就够跑出「每 tick 都撞上限」,且秒级跑完。
 *
 * 那两条要证的是「试跑拦不拦」——拦与不拦跟对局长度无关,所以不必为及格线抬高它
 * (抬高反而要为一个死循环脚本花掉几十倍的事件预算)。
 */
const BUDGET_TRACK_TICK_LIMIT = 4;

/**
 * 评测网格要三份**真存档陪练**（钉死内容摘要）。它们的 `script.js` 字节入库在
 * `apps/cli/src/fixtures/archive/`（来源与「为什么不能裁剪」写在那里的 README），所以本文件
 * 读 fixture 而不读仓库根的 `archive/`——后者不入库，过去让这两条在干净克隆与 CI 上静默 skip。
 */
/** 本次冒烟用的假凭证环境变量:取唯一名,避免与宿主已有变量撞车(loadEnvFile 不该依赖覆盖语义)。 */
const CREDENTIAL_ENV_VAR = `GEN_CLI_SMOKE_KEY_${String(Date.now())}`;

let bundle = "";
let scratch = "";

beforeAll(async () => {
  mkdirSync(CLI_TEST_CACHE_ROOT, { recursive: true });
  scratch = mkdtempSync(join(CLI_TEST_CACHE_ROOT, "modelwar-gen-cli-"));
  bundle = `${scratch}/modelwar.mjs`;
  await bundleCli(entry, bundle);
});

afterAll(() => {
  rmSync(scratch, { force: true, recursive: true });
});

/** 假服务观察到的一次请求。 */
type Captured = {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
};

/**
 * 假端点的一步:一次 `tool_calls` 响应(线协议全形状)。
 *
 * `content` 刻意留空(工具调用那一轮模型通常不说话),`arguments` 是**字符串**——渠道形状就是
 * 这样,解析归动作层,不归传输层。
 */
type FakeToolCall = { readonly name: string; readonly argumentsJson: string };

/**
 * 起一个本地假端点(chat-completions 方言),按序回放 `turns`。
 *
 * ── 为什么是**一串**而不是一句 ──
 *
 * agent 形态下一次会话有多步,每步一次模型调用,而每步该回什么由**上一步的观测**决定:
 * 先写脚本、再 `evaluate`、最后 `done`。回同一句会让会话永远停在第一步的意图上。
 * 剧本用尽后重复最后一步(那是「模型不再有新动作」的最接近模拟)。
 *
 * 返回值带上收到的请求,好让断言能钉住「CLI 真的按配置打到了这个端点、带上了鉴权头」。
 */
const startFakeEndpoint = async (
  turns: readonly FakeToolCall[] = [
    {
      name: "bash",
      argumentsJson: JSON.stringify({
        command: `cat > /workspace/script.ts <<'EOF'\n${SMOKE_SCRIPT}EOF`,
      }),
    },
  ],
): Promise<{
  readonly baseUrl: string;
  readonly requests: readonly Captured[];
  readonly close: () => Promise<void>;
}> => {
  const requests: Captured[] = [];
  let call = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      requests.push({
        method: req.method ?? "",
        path: req.url ?? "",
        authorization: req.headers.authorization,
      });
      const turn = turns[call] ??
        turns[turns.length - 1] ?? { name: "finish", argumentsJson: "{}" };
      call += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: `call-${String(call)}`,
                    type: "function",
                    function: { name: turn.name, arguments: turn.argumentsJson },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("假端点没有拿到端口");
  }
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
};

/** 造一个装得上 gen 管线的临时根(与 `gen-archive.test.ts` 同一形态:安装面走符号链接)。 */
const mkRoot = (baseUrl: string, tickLimit: number): string => {
  const root = mkdtempSync(`${scratch}/root-`);
  symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "dir");
  symlinkSync(join(repoRoot, "packages"), join(root, "packages"), "dir");
  symlinkSync(join(repoRoot, "tsconfig.scripts.json"), join(root, "tsconfig.scripts.json"));
  // 真试跑（冻结期最后一栏）从安装根读入口产物、地图与基准对手：三处符号链接，
  // 与编译/校验走安装面的fixture 纪律一致（只读，不写回仓库）。
  symlinkSync(join(repoRoot, "apps"), join(root, "apps"), "dir");
  symlinkSync(join(repoRoot, "maps"), join(root, "maps"), "dir");
  symlinkSync(join(repoRoot, "benchmarks"), join(root, "benchmarks"), "dir");
  // 四份存档陪练：只把 `script.js` 符号链接进来（**不要**链接整个 archive 目录——
  // 那是读盘面的根，gen 会往 `<root>/archive/<slug>/` 里写候选与证据）。
  // 源是**入库 fixture**，不是仓库根的 `archive/`（后者不入库，见文件头注）。
  for (const identity of TRIAL_SPARRING_LADDER) {
    const dir = join(root, "archive", identity.id, identity.runId);
    mkdirSync(dir, { recursive: true });
    symlinkSync(
      sparringScriptPathIn({ slug: identity.id, runId: identity.runId }),
      join(dir, "script.js"),
    );
  }
  mkdirSync(join(root, "docs", `rules-${RULESET_VERSION}`), { recursive: true });
  // 首条消息只内联目录说明:契约正文(`rules.md` / `api.md`)留在 `/contract`,由模型花步自己读。
  writeFileSync(join(root, "docs", `rules-${RULESET_VERSION}`, "README.md"), CONTRACT_INDEX);
  // 首条 user 与 system 的模板:agent 形态下这两份是**必读盘**的输入,缺了不静默降级。
  mkdirSync(join(root, "prompts"), { recursive: true });
  writeFileSync(join(root, "prompts", "agent.md"), AGENT_TEMPLATE);
  writeFileSync(join(root, "prompts", "agent-system.md"), AGENT_SYSTEM_TEMPLATE);
  mkdirSync(join(root, "rulesets"), { recursive: true });
  // 网格满场：每场打多少 tick 由调用点给（夹具取值）。冒烟那一条要盖住及格线的存活下限，
  // 预算轨那两条只要秒级跑完——两个取值的理由分别在 `SMOKE_TICK_LIMIT` / `BUDGET_TRACK_TICK_LIMIT` 上。
  const ruleset = JSON.parse(
    readFileSync(join(repoRoot, "rulesets", `${RULESET_VERSION}.json`), "utf8"),
  ) as Record<string, unknown>;
  writeFileSync(
    join(root, "rulesets", `${RULESET_VERSION}.json`),
    JSON.stringify({ ...ruleset, tickLimit }),
  );
  writeFileSync(
    join(root, "models.yaml"),
    [
      "models:",
      "  - slug: alpha",
      "    endpointFamily: chat-completions",
      `    baseUrl: ${baseUrl}`,
      "    modelId: provider/alpha-1",
      `    credentialEnvVar: ${CREDENTIAL_ENV_VAR}`,
      "    channelId: gen-test-channel",
      // agent 形态的上下文守卫要窗口大小才判得了「再发一次会不会越过 80%」,
      // 读不到就拒跑而不是静默跳过守卫(pipeline.ts 那条前置判据)。
      "    contextLength: 100000",
      "",
    ].join("\n"),
  );
  // 凭证只从环境变量读;`.env` 只是本机便利(存在才加载),绝不入库。
  writeFileSync(join(root, ".env"), `${CREDENTIAL_ENV_VAR}=smoke-fake-key\n`);
  return root;
};

/** 生产形态的工作区落点:`<root>/.workspaces/<slug>/<runId>/`(见 `pipeline.ts`)。 */
const workspaceOf = (root: string, runId: string): string =>
  join(root, ".workspaces", "alpha", runId);

/** 读回试跑观测文件（`archive/<slug>/observed-<runId>.jsonl`）的每一行；形状由入口那一侧写。 */
type ObservationRow = {
  readonly matchIndex: number;
  readonly delivered: number;
  readonly captures: number;
  readonly noScoreSource: boolean;
  /** 候选座位的行动事实（v2 观测行才有；本夹具的脚本恒能写出这两栅）。 */
  readonly actionFacts?: {
    readonly calls: { readonly attack: number };
    readonly productionOrders: {
      readonly worker: number;
      readonly melee: number;
      readonly ranged: number;
      readonly cavalry: number;
    };
  };
};

const readObservationLines = (path: string): readonly ObservationRow[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as ObservationRow);

/** 跑 CLI 子进程到退出;异步等待,让本进程的假端点能应答(见文件头注)。 */
const runCli = (
  args: readonly string[],
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle, ...args], { cwd: repoRoot });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });

it("冒烟:假端点后端到端跑通一次会话(真网格,候选过线即成功档)", { timeout: 120_000 }, async () => {
  // 一次 agent 会话三步:写脚本 → evaluate(提交并跑满整张网格) → done。
  const endpoint = await startFakeEndpoint([
    writeScriptAction("bash", SMOKE_SCRIPT),
    toolAction("evaluate"),
    toolAction("finish"),
  ]);
  try {
    const root = mkRoot(endpoint.baseUrl, SMOKE_TICK_LIMIT);
    const result = await runCli(["gen", "--config", "models.yaml", "--root", root]);
    // 这条用例验的是**接线**:CLI → 真 HTTP 适配器 → 假端点 → 单会话 loop → 真网格 → 及格线 → 落档。
    // 真网格接上之后,那次 evaluate 有成绩 → 有候选 → 过了及格线 → 成功档、退出 0。
    expect(result.status, result.stderr).toBe(0);

    // 真打到了假端点：POST /chat/completions，带上 Bearer 鉴权头；三步各一次调用。
    expect(endpoint.requests).toHaveLength(3);
    for (const request of endpoint.requests) {
      expect(request.method).toBe("POST");
      expect(request.path).toBe("/chat/completions");
      expect(request.authorization).toBe("Bearer smoke-fake-key");
    }

    // 有候选 → 三件套目录(不是 failed-*.json)。
    const slugDir = join(root, "archive", "alpha");
    const names = readdirSync(slugDir);
    expect(names.some((name) => name.startsWith("failed-"))).toBe(false);
    const runId = names.find((name) => /^\d/u.test(name)) as string;
    expect(runId).toBeDefined();
    expect(existsSync(join(slugDir, runId, "script.js"))).toBe(true);

    const meta = JSON.parse(readFileSync(join(slugDir, runId, "meta.json"), "utf8")) as {
      archiveSchemaVersion: number;
      generatedAt: string;
      startedAt: string;
      protocolRounds: number;
      prompts: readonly string[];
      steps: readonly { action: { kind: string }; stdout: string }[];
      termination: string;
      atStep: number;
      harnessDigest: string;
      harnessVersion: string;
      contextLength: number;
      scriptSha256: string;
      optimization: {
        version: number;
        candidates: readonly {
          step: number;
          scriptFile: string;
          observationsFile: string;
          scriptSha256: string;
          score: { countedMatches: number };
          matchCount: number;
        }[];
      };
    };
    expect(meta.archiveSchemaVersion).toBe(ARCHIVE_SCHEMA_VERSION);
    // 会话起点：真 CLI 跑出来的档里它就在盘上，是合法 ISO，且不晚于冻档时刻（取值在会话开始前）。
    // 这一格只作留档：报告里由它派生的指标一个也没有（见 `archive-report` 的会话起点那一行）。
    expect(meta.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
    expect(meta.startedAt).toBe(new Date(meta.startedAt).toISOString());
    expect(Date.parse(meta.startedAt)).toBeLessThanOrEqual(Date.parse(meta.generatedAt));
    // v3 的公式:轮数 = 过程记录条数;起始 prompt 恒一条(不是每步一份)。
    expect(meta.protocolRounds).toBe(3);
    expect(meta.steps).toHaveLength(3);
    expect(meta.steps.map((step) => step.action.kind)).toEqual(["bash", "evaluate", "done"]);
    expect(meta.prompts).toHaveLength(1);
    expect(meta.termination).toBe("done");
    expect(meta.atStep).toBe(3);
    // 身份从第一份 agent 档起就写。
    expect(meta.harnessDigest).toMatch(/^[0-9a-f]{64}$/);
    // 用真源常量,不抄字面量:票 06 把代号换成 `tool-call/1.0` 时这条断言留在了旧世界,
    // 而它只在 sandbox 项目里跑,`verify` 覆盖不到——抄字面量就会这样静默过期。
    expect(meta.harnessVersion).toBe(HARNESS_VERSION);
    expect(meta.contextLength).toBe(100_000);

    // evaluate 那一步的 stdout = 头条 + 紧凑对差表 + 逐场一行 + 一行导航(「观测外置」)。
    const evaluateStdout = meta.steps[1]?.stdout ?? "";
    // 头条在前:总分与均分,带「第 N/3 次」。
    expect(evaluateStdout.split("\n")[0]).toContain("总分");
    expect(evaluateStdout).toContain("均 ");
    expect(evaluateStdout).toContain("第 1/3 次");
    // 「通过」不再是判定词:跑完只说明预算没触限。
    expect(evaluateStdout).toContain("预算未触限");
    // 对差表是紧凑的(表头只写一次),逐场一行**在回执里**。
    expect(evaluateStdout).toContain("座位/图");
    expect(evaluateStdout).toMatch(/^逐场 #\d{2} /mu);
    expect(evaluateStdout).toContain("/workspace/.observations/1.md");
    // 最差三场的**正文**不常驻,但导航行必须指得到它。
    expect(evaluateStdout).not.toMatch(/^- 第 \d+ 个对局/mu);
    expect(evaluateStdout).toContain("三、最差三场");

    // ── 候选:一次 evaluate 一条,无 `stage`,步号即那一步 ──
    expect(meta.optimization.version).toBe(3);
    expect(meta.optimization.candidates).toHaveLength(1);
    const candidate = meta.optimization.candidates[0]!;
    expect(candidate.step).toBe(2);
    expect(Object.hasOwn(candidate, "stage")).toBe(false);
    expect(candidate.observationsFile).toBe(`observed-${runId}-round-2.jsonl`);
    expect(candidate.scriptFile).toBe(`${candidate.observationsFile}.candidate.js`);
    expect(candidate.matchCount).toBe(TRIAL_MATCHES_PER_CANDIDATE);
    expect(candidate.score.countedMatches).toBe(TRIAL_MATCHES_PER_CANDIDATE);

    // 快照三件套都在档案目录里(既有命名族,不新建目录)。
    for (const name of [
      candidate.observationsFile,
      `${candidate.observationsFile}${TRIAL_GRID_SUMMARY_SUFFIX}`,
      candidate.scriptFile,
      `${candidate.observationsFile}.candidate.ts`,
    ])
      expect(existsSync(join(slugDir, name)), name).toBe(true);

    // 胜者就是末位候选(没有 selection):冻结的三件套与候选条目字节同源。
    const candidateBytes = readFileSync(join(slugDir, candidate.scriptFile));
    expect(meta.scriptSha256).toBe(candidate.scriptSha256);
    expect(readFileSync(join(slugDir, runId, "script.js")).equals(candidateBytes)).toBe(true);
    expect(readFileSync(join(slugDir, runId, "script.ts"), "utf8")).toBe(
      readFileSync(join(slugDir, `${candidate.observationsFile}.candidate.ts`), "utf8"),
    );

    // 网格真的跑满了整张:观测原料进档案,派生视图进工作区。
    const grid = JSON.parse(
      readFileSync(
        join(slugDir, `${candidate.observationsFile}${TRIAL_GRID_SUMMARY_SUFFIX}`),
        "utf8",
      ),
    ) as { plan: { matches: readonly { map: string }[] }; scriptSha256: string };
    expect(grid.plan.matches).toHaveLength(TRIAL_MATCHES_PER_CANDIDATE);
    expect([...new Set(grid.plan.matches.map((match) => match.map))]).toEqual([
      ...TRIAL_GRID_MAP_NAMES,
    ]);
    expect(grid.scriptSha256).toBe(candidate.scriptSha256);
    const observations = readObservationLines(join(slugDir, candidate.observationsFile));
    expect(observations).toHaveLength(TRIAL_MATCHES_PER_CANDIDATE);
    expect(observations.map((line) => line.matchIndex)).toEqual(
      Array.from({ length: TRIAL_MATCHES_PER_CANDIDATE }, (_, index) => index),
    );
    // 逐场读数讲的是**这版脚本自己**的事,而它是一版真能打的脚本:每一场都造过战斗单位、
    // 每一场都开过打。旧夹具是「什么都不做」的最简桩,这几栅恒为 0——它恰好因此过不了及格线,
    // 也正是夹具必须换成基准脚本的那个原因(取舍见 `SMOKE_SCRIPT`)。
    //
    // 只钉「有没有」,不钉具体数值:数值跟着对局走,接线不跟着。
    const combatOrdersOf = (line: ObservationRow): number => {
      const orders = line.actionFacts?.productionOrders;
      return orders === undefined ? 0 : orders.melee + orders.ranged + orders.cavalry;
    };
    expect(observations.every((line) => combatOrdersOf(line) > 0)).toBe(true);
    expect(observations.every((line) => (line.actionFacts?.calls.attack ?? 0) > 0)).toBe(true);
    expect(observations.some((line) => line.delivered > 0)).toBe(true);

    // 派生视图(聚合 + 逐场 + 最差三场)留在工作区,不进档案。
    const observationsDir = join(workspaceOf(root, runId), ".observations");
    expect(readdirSync(observationsDir)).toEqual(["1.md"]);
    const view = readFileSync(join(observationsDir, "1.md"), "utf8");
    expect(view).toContain("二、逐场一行");
    expect(view).toContain("三、最差三场");
  } finally {
    await endpoint.close();
  }
});

/** 死循环惯犯：过得了 tsc 与静态校验，但每 tick 必然触碰事件计数上限。 */
const HABITUAL_SCRIPT = `function loop() {\n  while (true) {\n  }\n}\n`;

/**
 * 崩掉的脚本：过得了 tsc 与静态校验，但每 tick 都让 `loop()` 抛出未捕获异常。
 *
 * 与上面那份惯犯的区别正是这条用例要钉的东西：**算得慢不判负、崩了才判负**（`rules.md` §8）。
 */
const THROWING_SCRIPT = `function loop() {\n  throw new Error("boom");\n}\n`;

it(
  "惯犯不再判死:死循环脚本试跑不拦(超预算只作废那一 tick),零候选仍落失败档",
  { timeout: 120_000 },
  async () => {
    // 写惯犯脚本 → evaluate(真试跑,满网格照跑不拦) → done。
    // 试跑不打回这一版,但及格线会:它一个战斗单位都没造、8 局全垫底且撑不过存活下限。
    // 于是这次会话仍然零候选 → 失败档(「失败 = 一个候选都没有」),只是拒它的换了人。
    const endpoint = await startFakeEndpoint([
      writeScriptAction("bash", HABITUAL_SCRIPT),
      toolAction("evaluate"),
      toolAction("finish"),
    ]);
    try {
      const root = mkRoot(endpoint.baseUrl, BUDGET_TRACK_TICK_LIMIT);
      const result = await runCli(["gen", "--config", "models.yaml", "--root", root]);
      // 零候选 → 非零退出。走到这里的**不是**试跑:超事件预算只作废那一 tick 的意图,
      // 整张网格照跑,分数照出。
      expect(result.status, result.stderr).toBe(1);

      const slugDir = join(root, "archive", "alpha");
      const names = readdirSync(slugDir);
      const failureName = names.find((name) => name.startsWith("failed-")) as string;
      expect(failureName).toBeDefined();
      const record = JSON.parse(readFileSync(join(slugDir, failureName), "utf8")) as {
        runId: string;
        classification: string;
        diagnostics: readonly string[];
        message: string;
        steps: readonly { action: { kind: string }; stdout: string; exitCode: number }[];
        termination: string;
      };
      expect(record.classification).toBe("contract");
      // v3 失败档与成功档同键集合：过程记录与终止原因都在。
      expect(record.termination).toBe("done");
      expect(record.steps).toHaveLength(3);
      expect(record.steps[1]?.action.kind).toBe("evaluate");

      // ── 新行为就钉在这一行：跑爆预算的脚本试跑**不再**打回 ──
      //
      // 旧规则里这一格是非零(「预算触限即拒收」),而那条判据会把新规则拦在试跑阶段:
      // 现在 evaluate 退出 0,回执里是一次真成绩,不是一句「拦下」。
      expect(record.steps[1]?.exitCode).toBe(0);
      const evaluateStdout = record.steps[1]?.stdout ?? "";
      expect(evaluateStdout).toContain("总分");
      expect(evaluateStdout).not.toContain("拦下");

      // 拒它的是及格线,不是试跑:理由取自已落盘的逐场事实,并且带支撑数。
      expect(record.message).toContain("没过及格线");
      const diagnostics = record.diagnostics.join("\n");
      expect(diagnostics).toContain("及格线拒收 第 2 步");
      expect(diagnostics).toContain("都没有造过战斗单位");
      // 旧判据不再开口:这一版一次都没崩,「试跑未通过」不该出现在任何一处。
      expect(diagnostics).not.toContain("试跑未通过");

      // 网格真的跑满了一张(结论建立在跑过的读数上,不是「没跑」)。
      const observationsDir = join(workspaceOf(root, record.runId), ".observations");
      expect(readdirSync(observationsDir)).toContain("1.md");
    } finally {
      await endpoint.close();
    }
  },
);

it("崩了就拦:抛未捕获异常的脚本试跑仍打回,失败档诊断带试跑明细", { timeout: 120_000 }, async () => {
  // 判负只剩这一条轨(`rules.md` §8),试跑也只在这条轨上打回——所以必须有用例看着它,
  // 否则「预算轨降级」很容易顺手把「崩了也不拦」一起做出来而没人发现。
  const endpoint = await startFakeEndpoint([
    writeScriptAction("bash", THROWING_SCRIPT),
    toolAction("evaluate"),
    toolAction("finish"),
  ]);
  try {
    const root = mkRoot(endpoint.baseUrl, BUDGET_TRACK_TICK_LIMIT);
    const result = await runCli(["gen", "--config", "models.yaml", "--root", root]);
    expect(result.status, result.stderr).toBe(1);

    const slugDir = join(root, "archive", "alpha");
    const failureName = readdirSync(slugDir).find((name) => name.startsWith("failed-")) as string;
    expect(failureName).toBeDefined();
    const record = JSON.parse(readFileSync(join(slugDir, failureName), "utf8")) as {
      diagnostics: readonly string[];
      message: string;
      steps: readonly { action: { kind: string }; stdout: string; exitCode: number }[];
    };
    // 打回发生在试跑:evaluate 非零退出,被拦下的一次不产出候选。
    expect(record.steps[1]?.action.kind).toBe("evaluate");
    expect(record.steps[1]?.exitCode).not.toBe(0);
    // 明细在 **stdout**(服务的正常输出,不是错误流):诊断为空的失败档答不了「为什么没成绩」。
    // 拦下的话术只有一个出处(`renderBlockedTrip`),所以这里逐字对它的两个特征句。
    const diagnostics = record.diagnostics.join("\n");
    expect(diagnostics).toContain("试跑未通过");
    expect(diagnostics).toContain("抛出了未被吞掉的异常");
    // 零候选那一路的一句人话:处方是「修掉抛异常的地方」,不是「去跑一次 evaluate」。
    expect(record.message).toContain("没有产出任何候选");
  } finally {
    await endpoint.close();
  }
});
