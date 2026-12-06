/**
 * 契约包那三条散文判据与骨架**指针**判据的自测。
 *
 * ── 为什么这些用例必须包含「正向对照」 ──
 *
 * 三条判据都是「找出违规」。一条判据只要写宽一点,它就永远不会红,而**永远绿的判据与没有判据
 * 是同一种东西**。所以每个判据都配一份两面的用例:造一处违规(必须报)、拿仓库里真实的那份
 * (必须不报)。后者是这份自测里最要紧的一条:它同时证明「判据不是恒红」。
 *
 * ── 指针判据那几条为什么要造字符串而不是读真文件 ──
 *
 * 真文件只有一种形态(§6 现在是对的)。判据的失败路径——小节标题被改写、指针指向别的路径、
 * §6 里又贴回一段完整脚本——在真文件上全走不到。而这几条正是它存在的理由:判据失明时必须报错,
 * 不能悄悄放过「散文又开始复制骨架字节」这种形态,那正是老判据被撤掉的成因。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import {
  CONTRACT_DIR,
  CONTRACT_FILES,
  CONTRACT_INDEX_PATH,
  directoryFindings,
  indexCoverageFindings,
  mentionedMountPaths,
  writableWorldFindings,
} from "./contract-package.ts";
import {
  SKELETON_MOUNT_PATH,
  skeletonNoBytesCopyFindings,
  skeletonPointerFindings,
  skeletonSection,
} from "./contract-skeleton.ts";

/** 本文件在 `<repo>/packages/tools/src/` 下,上溯三级是仓库根。 */
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

const read = (relative: string): string => readFileSync(`${repoRoot}${relative}`, "utf8");

/** 契约目录下递归收出来的文件,路径相对 `CONTRACT_DIR`。与门禁入口里那份读法一致。 */
const actualContractFiles = (): readonly string[] => {
  const found: string[] = [];
  const visit = (relative: string): void => {
    const absolute = join(repoRoot, CONTRACT_DIR, relative);
    if (!existsSync(absolute)) {
      return;
    }
    if (statSync(absolute).isDirectory()) {
      for (const entry of readdirSync(absolute)) {
        visit(relative === "" ? entry : `${relative}/${entry}`);
      }
      return;
    }
    found.push(relative);
  };
  visit("");
  return found;
};

/** 一份最小可用的假 API 文档:`§6` + 一个含入口声明的 ts 块。 */
const apiDoc = (sectionBody: string): string =>
  [
    "# 假契约",
    "",
    "## 5. 上一节",
    "",
    "```ts",
    "const unrelated = 1;",
    "```",
    "",
    "## 6. 骨架",
    "",
    sectionBody,
    "",
    "## 7. 下一节",
    "",
  ].join("\n");

/** 一份含顶层入口的围栏块,按**行**给——判据按行扫围栏,整段当一个元素传就永远配对不上。 */
const runnableBlockLines = ["```ts", "function loop() {", "  return;", "}", "```"];

const pointerLine = `完整形状就是 \`${SKELETON_MOUNT_PATH}\` 本身,本节不复述它的字节。`;

it("指针:§6 点名了骨架的挂载路径时不报", () => {
  expect(skeletonPointerFindings([pointerLine])).toEqual([]);
});

it("指针:§6 完全没提骨架时报,而不是静默通过", () => {
  const findings = skeletonPointerFindings(["这一节暂时是空的。"]);
  expect(findings.length).toBe(1);
  expect(findings[0]).toContain(SKELETON_MOUNT_PATH);
});

it("指针:§6 指向了另一份脚本时报——多指一份等于把「读哪份」变成选择题", () => {
  const findings = skeletonPointerFindings([pointerLine, "另见 `/contract/examples/starter.ts`。"]);
  expect(findings.length).toBe(1);
  expect(findings[0]).toContain("/contract/examples/starter.ts");
});

it("指针:同一份骨架被提两次不重复报(重复不是违规)", () => {
  expect(skeletonPointerFindings([pointerLine, pointerLine])).toEqual([]);
});

it("防回退:§6 里贴回一份含入口声明的脚本时报,并说出它有几分行", () => {
  // 这条是撤掉「逐字节相等」之后唯一的防线:有人把完整脚本贴回散文,两个家就又分叉了。
  const findings = skeletonNoBytesCopyFindings([pointerLine, ...runnableBlockLines]);
  expect(findings.length).toBe(1);
  expect(findings[0]).toContain("function loop(");
  expect(findings[0]).toContain("3 行");
});

it("防回退:§6 里只有散文与不含入口的片段时不报(片段不是复制骨架)", () => {
  expect(
    skeletonNoBytesCopyFindings([pointerLine, "```ts", "const me = getMyIndex();", "```"]),
  ).toEqual([]);
});

it("小节定位:编号被改写时找不到那一节,不猜「大概是后一节」", () => {
  // 定位锚是**编号**不是标题文字:标题措辞可以改,编号被改成「六、」就找不到它。
  const renumbered = apiDoc(pointerLine).replace("## 6. 骨架", "## 六、骨架");
  expect(skeletonSection(renumbered)).toBeUndefined();
});

it("小节定位:标题措辞改了但编号还在时照旧找得到(锁的是编号,不是措辞)", () => {
  const reworded = apiDoc(pointerLine).replace("## 6. 骨架", "## 6. 一份能跑的最小骨架");
  expect(skeletonSection(reworded)?.join("\n")).toContain(SKELETON_MOUNT_PATH);
});

it("小节定位:只取 §6 那一段,不把相邻小节算进来", () => {
  // 上一节里也有一个 ts 块;把它算进来,「§6 有没有复制骨架」这条判据就会被别处的代码带绿。
  const section = skeletonSection(apiDoc(pointerLine));
  expect(section?.join("\n")).not.toContain("const unrelated");
});

it("判据一:目录说明点名的挂载路径里,句末标点不会被当成路径的一部分", () => {
  expect([
    ...mentionedMountPaths("先读 `/contract/api.md`。再读 `/contract/rules.md`,最后看骨架。"),
  ]).toEqual(["api.md", "rules.md"]);
});

it("判据一:四条少写一条时报出来(只判「提到的都存在」会放过它)", () => {
  const findings = indexCoverageFindings(
    "`/contract/README.md` 与 `/contract/rules.md` 与 `/contract/api.md`",
  );
  expect(findings).toHaveLength(1);
  expect(findings[0]?.detail).toContain("/contract/examples/minimal.ts");
});

it("判据一:点名了清单外的路径时报出来", () => {
  const readme = CONTRACT_FILES.map((file) => `\`/contract/${file}\``).join(" 与 ");
  const findings = indexCoverageFindings(`${readme} 还有 \`/contract/notes.md\``);
  expect(findings).toHaveLength(1);
  expect(findings[0]?.where).toBe("/contract/notes.md");
});

it("判据二:目录说明里出现可写面时报出来", () => {
  expect(writableWorldFindings("把骨架复制到 `/workspace` 再改。")).not.toHaveLength(0);
  expect(writableWorldFindings("骨架是只读的,照抄即可。")).toHaveLength(0);
});

it("判据三:清单里的文件缺失、以及目录里多出清单外的文件,两个方向都报", () => {
  const missing = directoryFindings(["README.md", "rules.md", "api.md"]);
  expect(missing).toHaveLength(1);
  expect(missing[0]?.where).toBe("docs/rules-v2/examples/minimal.ts");

  const extra = directoryFindings([...CONTRACT_FILES, "notes.md"]);
  expect(extra).toHaveLength(1);
  expect(extra[0]?.where).toBe("docs/rules-v2/notes.md");

  expect(directoryFindings(CONTRACT_FILES)).toHaveLength(0);
});

it("正向对照:仓库里那份目录说明与那份目录,三条判据全部通过", () => {
  const readme = read(CONTRACT_INDEX_PATH);
  // 一份真实存在的目录说明:如果它对这三条全红,那么判据不是在挑漂移,是在收罚正常改写。
  expect(indexCoverageFindings(readme)).toHaveLength(0);
  expect(writableWorldFindings(readme)).toHaveLength(0);
  // 目录那一侧拿真实读盘的结果判,不是拿清单自己判自己——后者是一句恒真的断言。
  expect(directoryFindings(actualContractFiles())).toHaveLength(0);
});
