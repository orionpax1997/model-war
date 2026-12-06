/**
 * 首条消息里的**沙箱二进制清单**与 rootfs 里真实存在的东西是不是同一批(根脚本
 * `gate:prompt:commands`)。
 *
 * ── 它守的是什么 ──
 *
 * 模型对「沙箱里有什么」的全部认知来自首条消息那一份散文:它读不到 `packages/schema/src/sandbox-rootfs.ts`,
 * 也敲不出 `ls /bin` 之外的第二个信息源。于是这份散文与 rootfs 常量之间有两种漂,两种都会让模型
 * 拿步数去撞 127:
 *
 * - **常量里加了、散文没加**:模型不知道那个命令存在——它不会去试一个没被点名的东西。上一轮的
 *   `api.md` 中间段读不到就是这个形状:字节在那里,取它的工具不在 `bin/` 里,而散文只说「两条命令」。
 * - **散文里写了、常量里没有**:模型照着散文敲,拿到 `command not found`,然后是纠正、重试、浪费步。
 *
 * 所以判据是**集合相等**,两个方向都判。
 *
 * ── 宿主工具那一节已经不在本文件判了(票 04) ──
 *
 * 首条消息是两节(「静态二进制」⇄「宿主工具」),但两节的**真源不同**:二进制那一节的真源是
 * `SANDBOX_ROOTFS_FILES`,宿主工具那一节的真源是 `AGENT_TOOLS` 声明。一个判据只对住一个真源,
 * 于是两节各自一条门禁:本节判二进制(`gate:prompt:commands`),宿主工具归
 * `prompt-tools.ts`(`gate:prompt:tools`)。本文件仍负责**解析**两节(分组靠标题认,不解析就
 * 没法知道二进制那一节在哪里结束),但只对二进制那一节下判决。
 *
 * ── 为什么判的是模板文本,不是渲染结果 ──
 *
 * 挂在 `quick` 上的门禁必须零构建(hld §2.2.8):渲染器住在 `@model-war/gen`,
 * import 它就让快门禁依赖一次 `tsc -b`。而模板里的清单是**剧本文本**——渲染只替换
 * `{{contractIndex}}` / `{{contractDigest}}` 两处,不碰这份清单。所以判模板等于判模型看到的那段
 * 文本,不需要跑渲染器。常量侧同样读源码文本(`rootfs-drift.ts` 的取法),理由相同。
 *
 * ── 路径字面量的三份:`prompts/agent.md` 为什么不能合 ──
 *
 * 这条路径在本仓有三处字面量:`AGENT_TEMPLATE_PATH`(本文件)、`AGENT_TEMPLATE_NAME`
 * (`packages/gen/src/agent-prompt.ts`,渲染器的读盘点)、`AGENT_TEMPLATE_FILE`
 * (`gates.test.ts`,反例探针要改那份真实模板)。**它是被迫重复,不是第二份真源**:
 * 零构建纪律下工具包不能 import `@model-war/gen`(hld §2.2.8),而渲染器住在那里;
 * 反过来 gen 也不该为了一条路径去 import 一个门禁包。与 `SCHEMA_CONSTANTS_SOURCE` 同类——
 * 那份 schema 源码路径也不得不由门禁自己写一遍。
 *
 * 重复的代价被**读盘即错**抵住:三处任一写错,读的是不存在的文件,而空转判据当场红
 * (`run-prompt-commands-gate.ts` 的 `vacuousReason`:模板读到空就报「首条消息模板的正文」)。
 * 所以它是 **fail-closed 的重复**——漂了不会静默放过。
 *
 * ── 落选方案:占位符渲染 ──
 *
 * 让 `prompts/agent.md` 里带一个 `{{sandboxCommands}}`,渲染时从常量生成清单,散文就不可能漂。
 * 落选的理由是**门禁会退化成拿自己与自己比**:生成清单的是 `@model-war/gen`,判清单的是快门禁,
 * 而快门禁不能 import 它,于是判据只能把生成逻辑抄一份——那正是本仓最不想要的第二个家。
 * 静态散文 + 集合相等的门禁把「谁是真源」留在一处(常量),把「文案是否跟上了」交给一条会红的判据。
 */

import { staticBinariesOf } from "./sandbox-rootfs/rootfs-drift.ts";

/**
 * 模板的仓库相对路径。它是首条 `user` 消息的剧本(`agent-prompt.ts` 的 `loadAgentTemplate`)。
 *
 * 字面量在本仓有三份(本文件 / `agent-prompt.ts` / `gates.test.ts`),理由与「读不到即红」的
 * 兜底见文件头注「路径字面量的三份」。
 */
export const AGENT_TEMPLATE_PATH = "prompts/agent.md";

/** 静态二进制那一组的标题行。模板里必须**逐字**出现它:分组靠这一行认,换了词就是另一组。 */
export const BINARY_GROUP_HEADING = "### 静态二进制:通用命令";

/**
 * 宿主工具那一组的标题行。同上,逐字。
 *
 * 判决归 `gate:prompt:tools`(`prompt-tools.ts`),但**字面量住在这里**:分组解析在本文件,
 * 两条标题必须是同一处常量。它同时是三处读它的人的同一份真源——`gate:prompt:commands`
 * (解析分组)、`gate:prompt:tools`(判这一节的内容)、`prompt-commands.test.ts`(纯函数层)。
 */
export const HOST_TOOL_GROUP_HEADING = "### 宿主工具:调用它们,不在沙箱里";

/** 一条违规。`where` 指到文件或那个命令名,报告里直接读得懂。 */
export type PromptCommandFinding = {
  readonly where: string;
  readonly detail: string;
};

/** `bin/<名字>` → `<名字>`。清单项、报告与门禁说的都是名字,不是路径。 */
const commandNameOf = (path: string): string => path.slice("bin/".length);

/**
 * 推出沙箱里能敲的命令名。
 *
 * 规则的家**不在这里**:它住在 `sandbox-rootfs/rootfs-drift.ts` 的 `staticBinariesOf`——rootfs
 * 漂移判据(「哪几份必须是静态 ELF」)与本判据问的是同一件事,同包、零构建,所以直接复用,
 * 不另写一份「哪些是二进制」。薄壳已删(票 03),`bin/` 里现在只有二进制,没有例外。
 */
export const derivedBinaries = (files: readonly string[]): readonly string[] =>
  staticBinariesOf(files).map(commandNameOf);

/**
 * 清单里的一行:`- \`名字\` — 用途`。`index` 是它在模板里的行号(1 起),报错时指得到。
 *
 * `group` 是**解析结果**不是判决:`hostTools` 那一组的判决归 `gate:prompt:tools`,本文件
 * 用它只是为了知道「二进制那一节到这里结束了」。
 */
export type ListedCommand = {
  readonly name: string;
  readonly purpose: string;
  readonly group: "binaries" | "hostTools";
  readonly index: number;
};

/** 标题行(`##` 到 `######`)。 */
const HEADING = /^#{2,6}\s/u;

/**
 * 分组标题的判据:**逐字**等于某条分组标题,其余标题结束分组。
 *
 * 早先的判据是「标题里含『静态』/『薄壳』」,那是一条按词猜组的规则:模板把标题改成
 * 「本地命令」或「宿主工具」,清单就被静默归错组(甚至整组不算),而门禁会把它报成
 * 「沙箱里有而清单没写」——诊断指错了地方。所以判据换成常量与模板共享的两条字面量:
 * 模板写什么,这里就认什么;模板换了词,对应那条门禁当场红(`gate:prompt:commands` 判
 * 二进制那条标题,`gate:prompt:tools` 判宿主工具那条)。
 */
const groupOfHeading = (line: string): "binaries" | "hostTools" | undefined => {
  const heading = line.trim();
  if (heading === HOST_TOOL_GROUP_HEADING) return "hostTools";
  if (heading === BINARY_GROUP_HEADING) return "binaries";
  return undefined;
};

/**
 * 一行清单项。名字只取**第一对反引号**里的第一段(`sed -i 's/a/b/'` 这种用法写在用途里)。
 *
 * 分隔符认三种破折号,因为排版会被人顺手统一;用途没写成的行由各自的判决函数报。
 */
const LISTED_COMMAND = /^\s*-\s+`([^`]+)`\s*[—–-]+\s*(\S.*)$/u;

/** 模板里被点名、且在某个命令分组下面的那些行。两组都收,判决各归各的门禁。 */
export const listedCommands = (template: string): readonly ListedCommand[] => {
  const listed: ListedCommand[] = [];
  let group: "binaries" | "hostTools" | undefined;
  template.split("\n").forEach((line, offset) => {
    if (HEADING.test(line)) {
      group = groupOfHeading(line);
      return;
    }
    if (group === undefined) return;
    const match = LISTED_COMMAND.exec(line);
    if (match === null) return;
    const name = (match[1] ?? "").trim();
    const purpose = (match[2] ?? "").trim();
    if (name === "") return;
    listed.push({ name, purpose, group, index: offset + 1 });
  });
  return listed;
};

/** 单行用途的判据。两个字以下等于没说:「`wc` — 计数」也够,「`wc` —」不够。 */
export const MIN_PURPOSE_CHARS = 2;

/** 用途没写成的行报一条:`{group}` 那一节的清单项要各自给出用途。 */
export const purposeFindings = (
  listed: readonly ListedCommand[],
  group: ListedCommand["group"],
): readonly PromptCommandFinding[] =>
  listed
    .filter((item) => item.group === group && item.purpose.length < MIN_PURPOSE_CHARS)
    .map((item) => ({
      where: `${AGENT_TEMPLATE_PATH}:${String(item.index)}`,
      detail:
        `命令清单里的 \`${item.name}\` 没写用途。模型读到的是名字,不是用法:` +
        "「有这个命令」与「拿它干什么」两件事都得说,否则它还是得靠试。",
    }));

/**
 * 二进制那一节的判决:标题逐字在场 + 每项一句用途 + 组内唯一 + 集合相等(两个方向)。
 *
 * 空集合不在这里判——它是入口的空转判据。
 */
export const commandListFindings = (
  template: string,
  binaries: readonly string[],
): readonly PromptCommandFinding[] => {
  const listed = listedCommands(template);
  const findings: PromptCommandFinding[] = [];

  // 标题先判:它缺席时下面那堆「沙箱里有而清单没写」全是噪声,
  // 真正该改的是那一行标题(或者它被挪走了)。
  if (!template.split("\n").some((line) => line.trim() === BINARY_GROUP_HEADING)) {
    findings.push({
      where: AGENT_TEMPLATE_PATH,
      detail:
        `首条消息里没有那条分组标题 \`${BINARY_GROUP_HEADING}\`(静态二进制组):分组靠它逐字认,` +
        "改了词就等于把整组从清单里抹掉——这一行保持逐字不变,措辞放进它下面的清单项里。",
    });
  }

  findings.push(...purposeFindings(listed, "binaries"));

  const got = listed.filter((item) => item.group === "binaries");
  const seen = new Set<string>();
  for (const item of got) {
    if (seen.has(item.name)) {
      findings.push({
        where: `${AGENT_TEMPLATE_PATH}:${String(item.index)}`,
        detail: `命令清单里 \`${item.name}\` 出现了不止一次。重复点名会让「一共有什么」读不清。`,
      });
    }
    seen.add(item.name);
  }

  const have = new Set(got.map((item) => item.name));
  const want = new Set(binaries);
  for (const name of want) {
    if (!have.has(name)) {
      findings.push({
        where: `${AGENT_TEMPLATE_PATH}:静态二进制`,
        detail:
          `沙箱里有 \`${name}\`(它由 rootfs 常量推出,属于静态二进制组),而首条消息的命令清单没有它。` +
          "模型不会去试一个没被点名的命令:能力在 `bin/` 里,但它不知道,于是拿步数去撞 127。" +
          `补一行清单项:名字 \`${name}\`、破折号、一句用途。`,
      });
    }
  }
  for (const item of got) {
    if (!want.has(item.name)) {
      findings.push({
        where: `${AGENT_TEMPLATE_PATH}:${String(item.index)}`,
        detail:
          `命令清单点名了 \`${item.name}\`,而 rootfs 常量里没有它。模型照这条敲会拿到 ` +
          "`command not found`——要么把它加进 `SANDBOX_ROOTFS_FILES` 并重跑 " +
          "`build:rootfs`,要么把这行删掉。",
      });
    }
  }

  return findings;
};

/**
 * 第二类判据:**清单是闭集,这件事本身要说出来**。
 *
 * ── 为什么不点名「缺哪几个」 ──
 *
 * 从前这里要求散文点名 `awk` 与 `sleep` 不存在。那是**把不可枚举的东西写成枚举**:模型顺手
 * 会敲的清单外命令远不止这两个(`cut` / `sort` / `tr` / `find` / `xargs` 都在真档里出现过),
 * 而每漏一个就多一次 `command not found`。点名两个反而教会了它「缺项是一份可数的差集」——
 * 于是它接着猜第三个。
 *
 * 现在要的是那句**闭集声明**(清单外一律 `command not found`,别试)与 `read -t` 那条等价写法,
 * 并且反向判一条:**不许点名某个具体命令「没有」**(那正是上面那种写法的痕迹)。
 *
 * 替代写法那一条仍然要:只声明「清单外都没有」而不给 `sleep` 的等价写法,模型仍然会去等一会儿
 * ——而沙箱里没有别的时间工具。
 */
export const CLOSED_WORLD_PHRASE = "command not found";

/** 散文里「某个具体命令不存在」那一种写法的形状:点名一个反引号名字说它没有。 */
const NAMED_ABSENCE = /没有\s*`([^`]+)`/gu;

export const closedWorldFindings = (template: string): readonly PromptCommandFinding[] => {
  const findings: PromptCommandFinding[] = [];
  if (!template.includes(CLOSED_WORLD_PHRASE)) {
    findings.push({
      where: AGENT_TEMPLATE_PATH,
      detail:
        `首条消息没有那句闭集声明(\`${CLOSED_WORLD_PHRASE}\`)。清单是**闭集**,而模型很容易把` +
        "「我只看见了这几个」读成「别的也有,只是没列」。不说清,它就会拿一次 `command not found`" +
        "换一条纠正,再花一步改。",
    });
  }
  if (!template.includes("read -t")) {
    findings.push({
      where: AGENT_TEMPLATE_PATH,
      detail:
        "首条消息没有给出等一会儿的等价写法(`read -t 1 </dev/null`)。只声明清单外都没有," +
        "模型仍然会去等一会儿——而沙箱里没有别的时间工具。",
    });
  }
  for (const matched of template.matchAll(NAMED_ABSENCE)) {
    const name = (matched[1] ?? "").trim();
    findings.push({
      where: AGENT_TEMPLATE_PATH,
      detail:
        `首条消息点名了 \`${name}\` 缺这一件。别点名「缺哪几个」:模型顺手会敲的清单外命令不可枚举,` +
        "点名两个等于教会它「缺项是一份可数的差集」,于是它接着猜第三个。改成一句闭集声明" +
        `(清单外一律 \`${CLOSED_WORLD_PHRASE}\`,别试)。`,
    });
  }
  return findings;
};

/**
 * 分段回显前缀的**真源路径**(相对仓库根)。
 *
 * 前缀行不行由模型认:它看到的是 `[分段] …` 那一行字节,而生成那行字节的是 `segmentWrapper()`。
 * 所以判据不能把前缀抄一份(改名就静默放过),要像 `gate:rootfs` 读 `SANDBOX_ROOTFS_FILES`
 * 那样读**源码文本**。零构建纪律下工具包不能 import `@model-war/gen`(hld §2.2.8),
 * 所以这一处路径字面量不得不写:写错就读不到文件,而读不到即红(`read-fail = red`),
 * 与 `AGENT_TEMPLATE_PATH` 同一形态。
 */
export const SEGMENT_PREFIX_SOURCE = "packages/gen/src/agent/sandbox/argv.ts";

/**
 * 从 `segmentWrapper()` 的源码文本里取出回显前缀。
 *
 * 取不到(`undefined`)由调用方当作红:那时候「散文里的前缀对不对」这件事根本没被判定,
 * 而一条没判定的绿比一条红更贵。
 */
export const segmentPrefixOf = (source: string): string | undefined => {
  const matched = /export const SEGMENT_REPORT_PREFIX = "([^"]+)"/u.exec(source);
  return matched?.[1];
};

/**
 * 第三类判据:**复合命令的退出码与分段回显,首条消息要把那三件事说清**。
 *
 * ── 它守的是什么 ──
 *
 * 一步就是一次 `bash -c`(`sandbox/argv.ts`),`SandboxStepResult` 只有一个 `exitCode`
 * (`sandbox/execute.ts`):`sed -i … && grep -n 新 /workspace/script.ts` 在 `grep` 没命中时
 * 回 `1`——与前半个重写失败长得一模一样。真档 s60 因此多花了两步去确认自己的重写到底成没成。
 *
 * 沙箱侧已经补上了**分段回显**(`sandbox/argv.ts` 的 `segmentWrapper`):stderr 里会带
 * `<前缀> 第 k 处失败 (那段命令) 退 N`。但模型读不到那段代码——它只能从首条消息里学到
 * 「这行是什么、k 是什么」与「整串退出码仍取最后一条」。**散文与回显不同步,等于回显不存在**:
 * 模型会把一行叫自己不认识的 `<前缀>` 当成别的程序的错。
 *
 * 所以判据落在**模型能读到的那段文本**上,三件事各自一句:
 *
 * 1. 分段行的形状与 `k` 的含义(「第几处失败」,不是行号);
 * 2. 整串退出码仍取自**最后一条**命令(`a && b` 是 `b` 的);
 * 3. 尾链 `grep` 退 1 **不代表**前面的重写失败。
 *
 * ── 为什么按句判,不按整行共现 ──
 *
 * 模板里那条 `bash` 清单项是一整行(几百字):在那一行上查「同时出现两个词」,删掉任意一句
 * 都还是绿——那些词在邻近句子里。所以先把文本按句号与换行拆成句,再在**单句**上查。
 * 一句只能靠说清那一件事才命中。
 *
 * ── 为什么前缀从源码读 ──
 *
 * 散文里写的必须是**真前缀**。手抄一份就会在改名后静默分叉(散文说 `[分段]`、回显打别的),
 * 而模型认的就是那一串字节。真源是 `SEGMENT_REPORT_PREFIX`,取法与 `gate:rootfs` 同款。
 */
export const compositeExitFindings = (
  template: string,
  segmentPrefix: string | undefined,
): readonly PromptCommandFinding[] => {
  const findings: PromptCommandFinding[] = [];
  // 按句号 / 换行拆句:模板那条 `bash` 清单项是一整行,整行查词太松(见头注)。
  const sentences = template.split(/[。\n]/u);

  if (segmentPrefix === undefined) {
    findings.push({
      where: SEGMENT_PREFIX_SOURCE,
      detail:
        "读不到 `SEGMENT_REPORT_PREFIX`。首条消息要与回显同形,而回显的前缀就是那个常量:" +
        "取不到它,「散文里的前缀对不对」这件事就没被判定(没判定的绿比红更贵)。",
    });
  } else {
    // ① 分段回显的**形状**:前缀 + 「处失败」得在同一句里,而且要说清 k 不是行号。
    // 前缀只按裸字面量查(不要求它单独占一对反引号):模板把它写进一整段代码片段里,
    // 要求反引号恰好包住前缀会把「写对了但引号位置不同」误判成没写。
    const shapeSaid = sentences.some(
      (sentence) =>
        sentence.includes(segmentPrefix) &&
        sentence.includes("处失败") &&
        (sentence.includes("第几处失败") || sentence.includes("不是原文行号")),
    );
    if (!shapeSaid) {
      findings.push({
        where: AGENT_TEMPLATE_PATH,
        detail:
          `首条消息没有说清沙箱回显里的 \`${segmentPrefix}\` 那几行(真前缀是 ` +
          `\`${segmentPrefix}\`,散文里得逐字出现它)。模型每一步都可能在 stderr 里读到 ` +
          `\`${segmentPrefix} 第 k 处失败 (…) 退 N\`,而它读不到生成那段文字的代码——` +
          "不说清前缀与 `k` 的读法(这一步里第几处失败,不是原文行号),它会把那行当成别人的错。",
      });
    }
  }

  // ② 「退出码取自最后一条」:同一句里既有「退出码」又有「最后」。
  const lastSegmentSaid = sentences.some(
    (sentence) => sentence.includes("退出码") && sentence.includes("最后"),
  );
  if (!lastSegmentSaid) {
    findings.push({
      where: AGENT_TEMPLATE_PATH,
      detail:
        "首条消息没有说清「整串退出码仍取自**最后一条**命令」。一步是一次 `bash -c`,所以 " +
        "`a && b` 的退出码是 `b` 的(`a` 失败就不跑 `b`)、`a; b` 的是 `b` 的。分段行不改变" +
        "这个事实——不说清,模型会把「有两个退出码」当两件事,或者拿分段行的 `退 1` 当成整串失败。",
    });
  }

  // ③ 「尾链 grep 退 1 不代表前面的重写失败」:那句否定必须写出来。
  const grepNotFailureSaid = sentences.some(
    (sentence) => sentence.includes("grep") && /不代表|不等于|并不说明/u.test(sentence),
  );
  if (!grepNotFailureSaid) {
    findings.push({
      where: AGENT_TEMPLATE_PATH,
      detail:
        "首条消息没有说清「链尾 `grep` 退 1 不代表前面的重写失败」。那是真档里最贵的一个误读" +
        "(s60 多花两步确认):分段行点的是 `grep`、不是它前面那半重写,而模型很容易反过来读。",
    });
  }

  return findings;
};
