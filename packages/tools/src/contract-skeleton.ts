/**
 * 起手骨架与 API 文档 §6 之间那条**指针**关系的判据。
 *
 * ── 这份文件替换掉了什么 ──
 *
 * 从前骨架是**抽出来的**:`api.md` §6 里放一份完整的 ` ```ts ` 围栏块,生成器把它逐字节抄进
 * `examples/minimal.ts`,门禁判「两份相等」。那条路的代价不是行数,而是**真源的位置**:
 * 改骨架得先改散文、再跑 `pnpm run generate`,而模型读到的又是生成的那份。于是「骨架是什么」
 * 这个问题,人得先问工具——一份本该由人维护的示例,成了两份人都不完整拥有的字节。
 *
 * 现在骨架**就是** `docs/rules-v2/examples/minimal.ts`,它自己就是真源;`api.md` §6 只负责
 * 说明它在哪、里面有什么可看。判据随之从「字节相等」变成「指针指对、且不再复述」。
 *
 * ── 三条判据,守三种不同的漂 ──
 *
 * 1. **指针指对了名字**:§6 小节里得出现 `/contract/examples/minimal.ts` 这个路径。指错名字与
 *    不指一样坏,而「指了但指错」比「没指」更难被读的人发现——他点不到,只会以为自己抄错。
 * 2. **指针没指到别处**:§6 里出现的每一个 `/contract/...` 路径都得是骨架自己。多指一份等于
 *    把「该读哪份」重新变成一道选择题。
 * 3. **§6 不再复制骨架的字节**:小节里不许再有含顶层入口 `function loop(` 的围栏块。这条是撤掉
 *    老判据之后的**唯一防回退**:有人把完整脚本重新贴回散文,两份就又分叉了,而这次没有生成器
 *    能把它抄回来。
 *
 * ── 为什么判在文本层、不判编译 ──
 *
 * 本模块被 `gate:contract` 读,那道门禁挂在 `quick` 上,而快门禁必须零构建(hld §2.2.8)。
 * 「骨架能不能编译」是另一件事,判在 `api-example-compile.test.ts` 里——那里本来就有参赛脚本
 * 那份编译配置,且它扫的是**文件**而不是散文,骨架成为真源之后正好归它管。
 *
 * 零构建因此是硬约束:只 import node 内置模块,不碰 `@model-war/schema`(它的 exports 指向 `dist`)。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** 真源:面向模型那份 API 文档(当前 active 契约)。 */
export const SKELETON_API_DOC = "docs/rules-v2/api.md";

/** 骨架的挂载落点。它同时是 `/contract` 四条里的第四条,与 `contract-package.ts` 那份清单一致。 */
export const SKELETON_ARTIFACT_PATH = "docs/rules-v2/examples/minimal.ts";

/** 它在沙箱里被读到的路径——指针判据要找的就是这个字符串。 */
export const SKELETON_MOUNT_PATH = "/contract/examples/minimal.ts";

/** 骨架所在小节。它同时是一句判据:**小节标题被改写**就让指针判据失败,而不是悄悄检查别处。 */
const SKELETON_SECTION_HEADING = /^##[\t ]+6\.[\t ]/;

/** 下一节的起点:小节从标题之后到下一个二级标题之前。 */
const NEXT_SECTION_HEADING = /^##[\t ]/;

/** 围栏行:三个反引号 + 可选信息串,行内不许有别的东西。 */
const FENCE = /^(?:`{3})([A-Za-z0-9_+-]*)[\t ]*$/;

/** 可运行脚本的判据:块内行首声明了顶层入口。与编译检查那条正则同一形态。 */
const ENTRY_DECLARATION = /^function loop\(/m;

/** `/contract/<path>` 形态的挂载路径。与 `contract-package.ts` 的 `MOUNT_TOKEN` 同一形态。 */
const MOUNT_TOKEN = /\/contract\/([A-Za-z0-9._/-]+)/g;

/**
 * 抽出 §6 那一节的正文行(不含小节标题)。抽不到标题时返回 `undefined`。
 *
 * 返回行而不是整段文本:三条判据都要按行看(围栏成对、路径逐条),先切行省得每处再切一遍。
 */
export const skeletonSection = (doc: string): readonly string[] | undefined => {
  const lines = doc.split("\n");
  const start = lines.findIndex((line) => SKELETON_SECTION_HEADING.test(line));
  if (start < 0) {
    return undefined;
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => NEXT_SECTION_HEADING.test(line));
  return end < 0 ? rest : rest.slice(0, end);
};

/** 一节里点名了哪些挂载路径。重复出现只算一条。 */
const mountsMentionedIn = (lines: readonly string[]): ReadonlySet<string> =>
  new Set([...lines.join("\n").matchAll(MOUNT_TOKEN)].map((match) => match[1] ?? ""));

/** 一节里那些**含顶层入口**的围栏块,各有多少行。用来报「你贴回了一份 N 行的完整脚本」。 */
const runnableBlocksIn = (lines: readonly string[]): readonly number[] => {
  const sizes: number[] = [];
  let open: string[] | undefined;
  for (const line of lines) {
    const fence = FENCE.exec(line);
    if (fence === null) {
      open?.push(line);
      continue;
    }
    if (open === undefined) {
      open = [];
      continue;
    }
    if (ENTRY_DECLARATION.test(open.join("\n"))) {
      sizes.push(open.length);
    }
    open = undefined;
  }
  return sizes;
};

/**
 * 判据一与二:§6 指向骨架,且只指向它。
 *
 * 两头都判。只判「提到了骨架」会放过「又指了一份别的」——那正是最可能的形态:有人想额外给一份
 * 完整示例,于是散文里出现第二个等着被 `cp` 的路径,而模型不知道该听谁的。
 */
export const skeletonPointerFindings = (lines: readonly string[]): readonly string[] => {
  const mentioned = mountsMentionedIn(lines);
  const findings: string[] = [];
  if (!mentioned.has("examples/minimal.ts")) {
    findings.push(
      `§6 没有指向 \`${SKELETON_MOUNT_PATH}\`。骨架的真源就是那份脚本,这一节必须让模型找得到它。`,
    );
  }
  for (const path of [...mentioned].sort()) {
    if (path !== "examples/minimal.ts") {
      findings.push(
        `§6 指向了 \`/contract/${path}\`,但起手骨架只有 \`${SKELETON_MOUNT_PATH}\` 一份。` +
          `这一节里出现第二个脚本路径,就把「该读哪份」重新变成了选择题。`,
      );
    }
  }
  return findings;
};

/**
 * 判据三:§6 不再复制骨架的字节。
 *
 * 「含顶层入口的围栏块」是判据,而不是「任何一个围栏块」:§6 里贴一行调用形状、一段错误码判别,
 * 都不算复制骨架。真正要拦的是**有人把一整份脚本贴回来**——那才会重新制造两个家。
 */
export const skeletonNoBytesCopyFindings = (lines: readonly string[]): readonly string[] => {
  const sizes = runnableBlocksIn(lines);
  if (sizes.length === 0) {
    return [];
  }
  const described = sizes.map((size) => `一份 ${String(size)} 行的`).join("、");
  return [
    `§6 里出现了 ${described}含顶层入口 \`function loop(\` 的围栏块,` +
      `而骨架的真源是 \`${SKELETON_ARTIFACT_PATH}\`——同一段代码存两份,两份之间的偏差没有任何东西判得了。` +
      `散文本节只该说明它在哪、里面有什么可看。`,
  ];
};

/**
 * 真源文件的读取入口。门禁要判的是**盘上的字节**,所以它替调用方拼绝对路径——
 * 每次调用都现读,不缓存:调用方可能在同一进程里改过文件(门禁自测就是这么干的)。
 */
export const readSkeleton = (repoRoot: string): string =>
  readFileSync(resolve(repoRoot, SKELETON_ARTIFACT_PATH), "utf8");
