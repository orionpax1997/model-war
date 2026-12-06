/**
 * 首条消息的命令清单判据(纯函数层)的自测。
 *
 * ── 为什么先测假世界 ──
 *
 * 真世界的反例(往 `SANDBOX_ROOTFS_FILES` 加一项、看门禁红)在 `gates.test.ts` 里,它证明的是
 * 「接线对」;这里证明的是**判据本身**:两个方向、分组、每项一句用途、缺项说明。喂假模板能
 * 把「少一条」「多一条」「放错组」「只点名不说用途」各打一次,而不必真改仓库。
 *
 * ── 判据收窄之后本文件只测二进制那一半 ──
 *
 * 宿主工具那一节的判决归 `prompt-tools.test.ts`(`gate:prompt:tools`)。本文件仍测**解析**
 * (分组靠两条标题认),因为二进制那一节的边界就是靠它划出来的。
 *
 * ── 断言的形状 ──
 *
 * 只断言「红/绿」与「点名了谁」。断言整句文案会让每次改措辞都动测试,而它守的是集合关系,
 * 不是措辞。
 */

import { expect, it } from "vitest";

import {
  BINARY_GROUP_HEADING,
  HOST_TOOL_GROUP_HEADING,
  closedWorldFindings,
  commandListFindings,
  SEGMENT_PREFIX_SOURCE,
  compositeExitFindings,
  segmentPrefixOf,
  derivedBinaries,
  listedCommands,
} from "./prompt-commands.ts";

/** 两组齐备的假模板:与真模板同形(两个分组标题 + 每项一句用途 + 缺项说明)。 */
const TEMPLATE = [
  "## 沙箱里有什么",
  "",
  BINARY_GROUP_HEADING,
  "",
  "- `bash` — 命令串的执行者。",
  "- `sed` — 取行段与就地改。",
  "",
  HOST_TOOL_GROUP_HEADING,
  "",
  "- `check` — 检查当前脚本。",
  "",
  "清单外一律 `command not found`,别试;要等一会儿用 `read -t 1 </dev/null`。",
].join("\n");

const BINARIES = ["bash", "sed"];

const red = (findings: readonly { where: string; detail: string }[]): string =>
  findings.map((finding) => `${finding.where}:${finding.detail}`).join("\n");

it("分组规则:`bin/` 里每一个都是命令名,`contract/` 那类不是命令", () => {
  expect(derivedBinaries(["bin/sed", "bin/zsh", "bin/bash", "contract/api.md"])).toEqual([
    "bash",
    "sed",
    "zsh",
  ]);
  expect(derivedBinaries(["contract/api.md"])).toEqual([]);
});

it("解析:只收分组标题下面的清单项,行号指得到,用途原样留下", () => {
  const listed = listedCommands(TEMPLATE);
  expect(listed.map((item) => `${item.group}/${item.name}`)).toEqual([
    "binaries/bash",
    "binaries/sed",
    "hostTools/check",
  ]);
  expect(listed[1]?.index).toBe(6);
  expect(listed[1]?.purpose).toBe("取行段与就地改。");
  // 分组之外(顶层段落、其余标题下面)的清单项不算:它们不是命令清单的一部分。
  expect(listedCommands("## 别的\n\n- `nope` — 不在组里。")).toEqual([]);
});

it("分组标题换词:红在标题上,而不是报一堆「沙箱里有而清单没写」", () => {
  // 反例必须落在**二进制**那条标题上:宿主工具那条归 `gate:prompt:tools`,
  // 在这里改它只会让二进制那一节被整段抹掉,报的就不是标题那一条了。
  const renamed = TEMPLATE.replace(BINARY_GROUP_HEADING, "### 本地命令");
  const findings = commandListFindings(renamed, BINARIES);
  const text = red(findings);
  expect(text).toContain("分组标题");
  expect(text).toContain(BINARY_GROUP_HEADING);
  // 第一条就是标题那条:标题不对时下面那句「沙箱里有而清单没写」是噪声,指错了地方。
  expect(findings[0]?.detail).toContain("没有那条分组标题");
});

it("两组集合相等时绿", () => {
  expect(commandListFindings(TEMPLATE, BINARIES)).toEqual([]);
  expect(closedWorldFindings(TEMPLATE)).toEqual([]);
});

it("常量里加了、文案没加:红并点名那个命令", () => {
  const findings = commandListFindings(TEMPLATE, [...BINARIES, "__probe"]);
  expect(findings).toHaveLength(1);
  expect(red(findings)).toContain("__probe");
});

it("文案里写了、常量里没有:红并点名那个命令", () => {
  const findings = commandListFindings(
    TEMPLATE.replace("- `sed` —", "- `python3` — 齐备。\n- `sed` —"),
    BINARIES,
  );
  expect(findings).toHaveLength(1);
  expect(red(findings)).toContain("python3");
});

it("宿主工具写进二进制那一节:红在「沙箱里没有它」那一侧", () => {
  // 这一条守的是分节的意义:写着 `check` 却放在二进制一节,模型会以为它是本地命令。
  const mixed = TEMPLATE.replace("- `sed` —", "- `check` — 混进来了。\n- `sed` —");
  const findings = commandListFindings(mixed, BINARIES);
  expect(findings).toHaveLength(1);
  expect(red(findings)).toContain("check");
});

it("只点名不说用途:红", () => {
  const findings = commandListFindings(TEMPLATE.replace("— 取行段与就地改。", "—"), BINARIES);
  expect(findings).toHaveLength(1);
  expect(red(findings)).toContain("sed");
});

it("同一个命令写两遍:红", () => {
  const findings = commandListFindings(
    TEMPLATE.replace("- `sed` —", "- `bash` — 又一遍。\n- `sed` —"),
    BINARIES,
  );
  expect(red(findings)).toContain("不止一次");
});

it("闭集声明与替代写法:删掉那句话即红,删掉 `read -t` 也红", () => {
  const withoutSentence = TEMPLATE.split("\n")
    .filter((line) => !line.includes("command not found"))
    .join("\n");
  const missing = closedWorldFindings(withoutSentence);
  // 一句话同时说清闭集与替代写法:删了它,两条各报一次。
  expect(missing.length).toBe(2);
  expect(red(missing)).toContain("command not found");

  const withoutAlternative = TEMPLATE.replace("`read -t 1 </dev/null`", "别的方式");
  expect(red(closedWorldFindings(withoutAlternative))).toContain("read -t");
});

it("点名某一件「缺」什么就红:缺项是不可枚举的差集,点名两个等于教它接着猜第三个", () => {
  // 反面:从前这条判据**要求**散文点名 `awk` / `sleep` 不存在,于是它暗示「缺项是一份可数的
  // 差集」——模型接着猜第三个(`cut` / `sort` / `find` 都在真档里撞过 127)。
  const named = `${TEMPLATE}\n没有 \`awk\`,也没有 \`sleep\`:换个写法算。`;
  const findings = closedWorldFindings(named);
  expect(findings).toHaveLength(2);
  expect(red(findings)).toContain("awk");
  expect(red(findings)).toContain("sleep");
  // 诊断要说清「改写成闭集声明」,而不是「补上第三个名字」。
  expect(red(findings)).toContain("闭集");
});

// ── 复合命令的退出码与分段回显:首条消息要把那三件事说清 ────────────────
//
// 沙箱侧已经补上了分段回显(`sandbox/argv.ts` 的 `segmentWrapper`),但模型读不到那段代码:
// 它只能从首条消息里学到那行是什么、`k` 是什么,以及整串退出码仍取最后一条。
// 三件事各自可单独被删,所以各报一条。

/** 被引用的真前缀(与 `argv.ts` 的常量同一串;这里手写一份是测试自己的夹具,不是真源)。 */
const PREFIX = "[分段]";

/** 一份带三句可观测性说明的模板:与真模板同形。 */
const WITH_COMPOSITE_EXIT = TEMPLATE.replace(
  "- `bash` — 命令串的执行者。",
  "- `bash` — 命令串的执行者:stderr 里有 `[分段] 第 k 处失败 (…) 退 N`,k 是第几处失败、" +
    "不是原文行号。整串退出码仍取最后一条命令的。链尾 `grep` 没命中时 `exit 1` " +
    "不代表前面那半重写失败了。",
);

it("复合命令可观测:三句都在时绿", () => {
  expect(compositeExitFindings(WITH_COMPOSITE_EXIT, PREFIX)).toEqual([]);
});

it("复合命令可观测:删掉「分段回显的形状」即红,并点名前缀与 k 的读法", () => {
  // 分段行存在而散文没写:模型不认识那行,会把它当成别人的错。
  const withoutSegments = WITH_COMPOSITE_EXIT.replace(
    "stderr 里有 `[分段] 第 k 处失败 (…) 退 N`,k 是第几处失败、不是原文行号。",
    "",
  );
  const findings = compositeExitFindings(withoutSegments, PREFIX);
  expect(findings).toHaveLength(1);
  expect(red(findings)).toContain("分段");
  expect(red(findings)).toContain("第 k 处失败");
});

it("复合命令可观测:删掉「退出码取自最后一条」即红,并点名 `bash -c` 那一步", () => {
  const withoutLast = WITH_COMPOSITE_EXIT.replace("整串退出码仍取最后一条命令的。", "");
  const findings = compositeExitFindings(withoutLast, PREFIX);
  expect(findings).toHaveLength(1);
  expect(red(findings)).toContain("最后一条");
  // 诊断要指得到那一步的执行形状,否则人会去改沙箱执行器。
  expect(red(findings)).toContain("bash -c");
});

it("复合命令可观测:删掉「尾链 grep 不代表失败」即红(s60)", () => {
  const withoutGrep = WITH_COMPOSITE_EXIT.replace("不代表前面那半重写失败了", "");
  const findings = compositeExitFindings(withoutGrep, PREFIX);
  expect(findings).toHaveLength(1);
  expect(red(findings)).toContain("grep");
  expect(red(findings)).toContain("s60");
});

it("复合命令可观测:三句全删时报三条(不是一句正则合成一条)", () => {
  expect(compositeExitFindings(TEMPLATE, PREFIX)).toHaveLength(3);
});

it("复合命令可观测:散文写的不是真前缀时红(改名不能静默放过)", () => {
  // 前缀的真源是 `SEGMENT_REPORT_PREFIX`。手抄一份就会在改名后分叉:散文说旧名字、回显打新名字。
  const renamed = compositeExitFindings(WITH_COMPOSITE_EXIT, "[seg]");
  expect(renamed).toHaveLength(1);
  expect(red(renamed)).toContain("[seg]");
});

it("复合命令可观测:取不到前缀常量时红(没判定的绿比红更贵)", () => {
  const findings = compositeExitFindings(WITH_COMPOSITE_EXIT, undefined);
  expect(findings).toHaveLength(1);
  expect(red(findings)).toContain(SEGMENT_PREFIX_SOURCE);
});

it("分段前缀的读取:从源码文本里取到常量,取不到时交回 undefined", () => {
  // 取法是「读源码文本」而不是 import(零构建纪律,同 `gate:rootfs` 的 `sandboxRootfsConstantsFrom`)。
  expect(segmentPrefixOf('export const SEGMENT_REPORT_PREFIX = "[分段]";')).toBe("[分段]");
  expect(segmentPrefixOf("const OTHER = 1;")).toBeUndefined();
});
