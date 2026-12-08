/**
 * 首条消息渲染的自测(「只内联目录说明」「身份落末行」)。
 *
 * ── 最要紧的一条是「正文**不**在首条消息里」 ──
 *
 * 内联过整包、又改回来了:三份一起进首条消息把首轮 prompt 从 ~4.5KB 推到 ~60KB,而省下的只是
 * 那几步取读;那 60KB 会跟着只追加的历史一路重发。所以判据有两个方向,缺一不可:
 * 目录说明的全文在场,而 `rules.md` / `api.md` 的正文**不在**这条消息里——后者是这条用例的
 * 主断言,它挡的是「有人又把它塞回去」。
 *
 * ── 身份末行用真常量验,不用假值 ──
 *
 * 末行 `contract: <版本号> tree=sha256:<hex>` 的两半各有一个真源(`RULESET_VERSION` /
 * `CONTRACT_TREE_HASH`)。用例断言它就是那两个值,而不是「长得像 hex」——后者在版本号写成 `v1`
 * 或哈希取错来源时照样绿。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CONTRACT_TREE_HASH, RULESET_VERSION } from "@model-war/schema";
import { afterAll, expect, it } from "vitest";

import {
  AGENT_SYSTEM_TEMPLATE_NAME,
  AGENT_TEMPLATE_NAME,
  CONTRACT_INDEX_NAME,
  contractIdentityTrailer,
  loadAgentPrompt,
  loadAgentSystemTemplate,
  loadAgentTemplate,
  readContractIndex,
  renderAgentTemplate,
} from "./agent-prompt.js";
import { readRuleDocs, ruleDocsDir } from "./contract.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

const scratch = mkdtempSync(`${tmpdir()}/modelwar-agent-prompt-`);
afterAll(() => rmSync(scratch, { force: true, recursive: true }));

/** 契约包的四条挂载路径。写死是对的:它断言的是契约,不是「README 与它自己一致」。 */
const MOUNT_PATHS = [
  "/contract/README.md",
  "/contract/rules.md",
  "/contract/api.md",
  "/contract/examples/minimal.ts",
] as const;

const prompt = (): { readonly user: string; readonly system: string } => loadAgentPrompt(repoRoot);

const lastLine = (text: string): string => text.trimEnd().split("\n").at(-1) ?? "";

const readDoc = (file: string): string => readFileSync(join(ruleDocsDir(repoRoot), file), "utf8");

// ── 渲染是纯函数 ──────────────────────────────────────────────────────────

it("两个占位符各自替换:目录说明进正文,身份进末行", () => {
  const rendered = renderAgentTemplate(
    "{{contractIndex}}\n\n---\n\ncontract: {{contractDigest}}",
    "契约目录说明",
    { version: "v1", treeHash: "0".repeat(64) },
  );
  expect(rendered).toBe(`契约目录说明\n\n---\n\ncontract: v1 tree=sha256:${"0".repeat(64)}`);
});

it("身份行的形状是 `contract: <版本号> tree=sha256:<hex>`", () => {
  expect(contractIdentityTrailer({ version: "v2", treeHash: "ab".repeat(32) })).toBe(
    `v2 tree=sha256:${"ab".repeat(32)}`,
  );
});

it("目录说明为空即报错:首条消息的全部内容就是它", () => {
  expect(() => renderAgentTemplate("{{contractIndex}}{{contractDigest}}", "  \n")).toThrow(
    /契约目录说明是空的/,
  );
});

it("模板缺占位符即报错(渲染出的消息会悄悄少掉一段)", () => {
  expect(() => renderAgentTemplate("只有 {{contractIndex}}", "说明")).toThrow(/contractDigest/);
  expect(() => renderAgentTemplate("只有 {{contractDigest}}", "说明")).toThrow(/contractIndex/);
});

it("目录说明逐字内联:正文里出现占位符字样也照原样留下", () => {
  const index = "契约里提到 {{contractDigest}} 这个词";
  expect(
    renderAgentTemplate("{{contractIndex}}|{{contractDigest}}", index, {
      version: "v2",
      treeHash: "0".repeat(64),
    }),
  ).toBe(`${index}|v2 tree=sha256:${"0".repeat(64)}`);
});

it("替换值里的 `$&` / `` $` `` 不被当成特殊记号(shell 片段进契约是常态)", () => {
  // 字符串作 `replaceAll` 的替换值时,`$&` / `` $` `` / `$'` 会被展开成匹配到的内容与前后缀。
  // 契约里出现 `$?` / `$1` 是它们该有的样子,而一条「写对契约反而渲染错」的路不该存在。
  const dollarTrap = "shell 里的 $& 与 $' 与 $` 都是字面量";
  expect(
    renderAgentTemplate("{{contractIndex}}|{{contractDigest}}", dollarTrap, {
      version: "v2",
      treeHash: "0".repeat(64),
    }),
  ).toBe(`${dollarTrap}|v2 tree=sha256:${"0".repeat(64)}`);
});

// ── 读盘:模板与契约包 ───────────────────────────────────────────────────

it("两份模板各自从 `<root>/prompts/` 读盘", () => {
  const root = mkdtempSync(`${scratch}/root-`);
  mkdirSync(join(root, "prompts"), { recursive: true });
  writeFileSync(join(root, "prompts", AGENT_TEMPLATE_NAME), "首条消息");
  writeFileSync(join(root, "prompts", AGENT_SYSTEM_TEMPLATE_NAME), "协议");
  expect(loadAgentTemplate(root)).toBe("首条消息");
  expect(loadAgentSystemTemplate(root)).toBe("协议");
});

it("缺模板即报错(不静默降级)", () => {
  expect(() => loadAgentTemplate(join(scratch, "no-such-root"))).toThrow(/首条消息模板/);
  expect(() => loadAgentSystemTemplate(join(scratch, "no-such-root"))).toThrow(/system 模板/);
});

it("内联的就是目录说明那一份,逐字,且不带契约正文", () => {
  // 三份一起内联过一版,又改回来了:正文进第一轮会跟着只追加的历史一路重发。
  const index = readContractIndex(repoRoot);
  expect(index).toBe(readDoc(CONTRACT_INDEX_NAME));
  // 正文与骨架都不在这份内联里——它们在 `/contract` 下等模型自己读。
  expect(index).not.toContain(readDoc("rules.md"));
  expect(index).not.toContain(readDoc("api.md"));
});

it("目录说明读不到即报错,不静默降级成空消息", () => {
  const root = mkdtempSync(`${scratch}/root-partial-`);
  const dir = ruleDocsDir(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rules.md"), "机制");
  expect(() => readContractIndex(root)).toThrow(/目录说明/);
});

// ── 真模板渲染出来的首条消息 ─────────────────────────────────────────────

it("首条消息里四条挂载路径都在", () => {
  // 来源是目录说明的内联:模型要先知道四条各存在,才谈得上「哪一条要抄、哪一条备查」。
  for (const path of MOUNT_PATHS) {
    expect(prompt().user, `首条消息里没有 ${path}`).toContain(path);
  }
});

it("末行是身份:`contract: <版本号> tree=sha256:<hex>`,两半都取真源", () => {
  expect(lastLine(prompt().user)).toBe(
    `contract: ${RULESET_VERSION} tree=sha256:${CONTRACT_TREE_HASH}`,
  );
  expect(lastLine(prompt().user)).toMatch(
    new RegExp(`^contract: ${RULESET_VERSION} tree=sha256:[0-9a-f]{64}$`),
  );
});

it("首条消息只带目录说明:契约正文与骨架都不在里头", () => {
  const { user } = prompt();
  expect(user).toContain(readContractIndex(repoRoot));
  // 主断言:正文不在这条消息里。三份一起内联过一版——那让每一轮都重发五万字散文。
  const docs = readRuleDocs(repoRoot);
  for (const [name, text] of [
    ["rules.md", docs.rules],
    ["api.md", docs.api],
  ] as const) {
    expect(user, `首条消息里不该有 ${name} 的正文`).not.toContain(text);
  }
  // 正面的那一半:正文深处的那几处符号确实**不**在(它们的家是 `/contract`,由模型取读)。
  for (const text of ["### 1.2 座位自认", "function foeOwnerOf", "ERR_NOT_OWNER"]) {
    expect(user, `首条消息里不该有契约正文的 ${text}`).not.toContain(text);
  }
});

it("首条消息说清了分段回显与整串退出码**——链尾 grep 退 1 不代表前段失败(s60)**", () => {
  // 沙箱侧已补上分段回显(`sandbox/argv.ts` 的 `segmentWrapper`):stderr 里带
  // `[分段] 第 k 处失败 (…) 退 N`。模型读不到那段代码,所以那行是什么、k 怎么读,只能靠这句散文;
  // 同时整串退出码仍只取最后一条——少了这一半,一次「重写成功、尾链 grep 没命中」的回执照样
  // 会被读成「整串失败」(真档 s60 因此多花两步去确认一件已经做成了的事)。
  //
  // 这一条与 `gate:prompt:commands` 里的 `compositeExitFindings` 是同一事实的两层:门禁判
  // **模板文本里有那三句**(并在散文被删时红),这里判**模型真读到的那份成品里也有**
  // (渲染会替换占位符,若那几句落在被替掉的那一段里,门禁绿而模型看不到)。
  const { user } = prompt();
  expect(user, "首条消息没给分段回显的前缀与 k 的读法").toContain("[分段] 第 k 处失败");
  expect(user, "首条消息没说清 k 是第几处失败、不是行号").toContain("不是原文行号");
  expect(user, "首条消息没给整串退出码的取法").toContain("整串退出码仍取最后一条");
  expect(user, "首条消息没说清链尾 grep 的 exit 1 不代表前段失败").toContain("不代表重写失败");
  // 分离面:两种连接词各说一件事，只说一个会让人以为另一个相同。
  expect(user).toContain("`a && b` 是 `b` 的");
  expect(user).toContain("`a; b` 也是 `b` 的");
});

it("`/contract` 的定位是「契约正文的家」,不是一份可跳过的副本", () => {
  // 正文不内联之后,若模板仍写着「上面就是全文、不用去读」,模型就会凭目录说明硬写脚本——
  // 而 API 面、错误码、数值表都在正文里。所以这一节必须把它指回挂载点。
  const { user } = prompt();
  expect(user).toContain("/contract");
  expect(user).toContain("/contract/api.md");
  // 起手是照 minimal.ts 自己写第一版(工作区首轮是空的,没有预置片段可改)
  expect(user).toContain("/contract/examples/minimal.ts");
  expect(user).toContain("工作区一开始是**空的**");
  // 反证:首条消息里不再有「读契约不必花步」那种话术(它只在内联那一版成立)。
  expect(user).not.toContain("上面就是契约全文");
  expect(user).not.toContain("同一批字节");
});

it("`system` 原样用 `prompts/agent-system.md`:不渲染、无占位符", () => {
  const system = prompt().system;
  expect(system).toBe(loadAgentSystemTemplate(repoRoot));
  expect(system).not.toContain("{{");
  // 协议那一半与任务那一半是两条消息:system 里不写任务,首条消息里不写协议。
  expect(system).not.toContain("你的任务");
});

it("围栏块话术已随协议删除:`system` 与首条消息里都不再提它", () => {
  // 新协议是「一步一次工具调用」,围栏块已经不存在——两份提示词里若还留着「恰好一个 `bash`
  // 代码块」「动作块」这类话术,模型会照着旧形状输出,而那种输出现在只能拿到一条纠正。
  const { system, user } = prompt();
  for (const [what, text] of [
    ["system", system],
    ["首条消息", user],
  ] as const) {
    for (const phrase of ["代码块", "动作块", "围栏"]) {
      expect(text, `${what} 里还留着旧协议的「${phrase}」话术`).not.toContain(phrase);
    }
  }
  // 反过来:协议那一半得把新形状说清楚——「一次调用」与「工具声明」是它的两个落点。
  expect(system).toContain("一次工具调用");
  expect(system).toContain("工具声明");
});
