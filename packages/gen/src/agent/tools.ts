/**
 * 会话的**工具面**:七个工具的声明(名字 + 描述 + JSON Schema 参数),以及传输层交回的一次调用。
 *
 * ── 它是「模型看得见的世界」的一半 ──
 *
 * 请求里的 `tools` 是模型认知面的**结构**:`write` / `edit` / `check` / `probe` / `evaluate` / `finish`
 * 存在、要不要参数、`evaluate` 只有三次——这些在 API 层就写得下,比 `prompts/agent.md` 里一段散文可靠。
 * 所以描述文案不是注释,是协议的一部分:改它等于改 harness(进 `harnessDigest`,票 06)。
 * 与之配对的那一半在 `prompts/agent.md`(票 04),两者由 `gate:prompt:tools` 对住。
 *
 * ── 为什么不带 `parallel_tool_calls` / `tool_choice: "required"` ──
 *
 * 两个都是 OpenAI 专有键,别的渠道收到不确定的键可能直接 400(修订)。「一步恰好一次
 * 调用」由**动作层的判据**兜住(票 02 的 `multiple-tool-calls` 拒绝档),不靠请求体里的开关。
 * `tool_choice: "auto"` 本身写在 `chat-completions` 族的 `buildBody` 里(传输决定,不是声明内容)。
 *
 * ── 为什么 `argumentsJson` 是字符串,不是对象 ──
 *
 * 渠道给的就是一串 JSON 文本,我们不解析:解析失败是**模型可自我修正的格式失败**
 * (`malformed-arguments`,归动作层判、计一步、回纠正消息),放进传输层就变成了端点错误。
 * 另一头同样重要:发回历史时 `tool_calls[0].function.arguments` 就是这串字节,于是
 * 「发回去的 == 落盘的」在工具调用轮次里重新成立。
 *
 * ── 改常量写法就同步改门禁取法 ──
 *
 * `gate:prompt:tools`(票 04)是**零构建**门禁:它不能 import `@model-war/gen`,只能读本文件的
 * **源码文本**并按 `name: "xxx"` 取名字(`packages/tools/src/prompt-commands.ts` 与
 * `rootfs-drift.ts` 同一套 fail-closed 取法)。所以这里必须是**字面量数组**:别改成函数生成、
 * 别跨文件拼装、别用 `satisfies`,否则那条门禁读不到七个名字。
 *
 * ── 七个工具的心智顺序 ──
 *
 * 写 → 改 → 编 → 探 → 评 → 收工:`write` 整份覆盖、`edit` 多块替换、`check` 编译、`probe` 探预算、
 * `evaluate` 评一次、`finish` 收工。`bash` 留在首位是**历史形状**(协议从「文本围栏块 + fd 3 薄壳」
 * 换成原生 tool calling 时它就在第一位),不为排版的整齐去动它:`HOST_SERVICE_TOOLS` 的白名单也是
 * 按这份顺序派生出来的,reorder 只换来一次没有收益的 digest 断代。
 *
 * **`name:` 那一行必须仍是字符串字面量,`description` 可以是模板字符串**——门禁只按 `name:`
 * 取名字,描述里出现什么都不影响它。`probe` 与 `evaluate` 那两条正是模板字符串:它们报的场数
 * (`PROBE_MATCH_LIMIT` / `TRIAL_MATCHES_PER_CANDIDATE`)与"另几场仍可能越线"(网格总场数减去它)
 * 都是**派生值**,手写第二份就会与常量分叉,而模型读到的是描述、不是常量。
 */

import {
  EVALUATE_CALL_LIMIT,
  PROBE_CALL_LIMIT,
  PROBE_MATCH_LIMIT,
  TRIAL_GRID_COMBO_COUNT,
  TRIAL_GRID_MAP_NAMES,
  TRIAL_MATCHES_PER_CANDIDATE,
} from "@model-war/schema";

/**
 * 一条工具声明。
 *
 * `description` 是**给模型看的**,不是给维护者看的;`parameters` 是一份 JSON Schema 对象,
 * 原样进请求体的 `tools[].function.parameters`(chat 族)。不收参数的四个工具声明成空的
 * `properties` + `additionalProperties: false`——这比「省略 parameters」更明确:省略让模型
 * 猜「是不是可以带参数」。
 */
export type ToolDeclaration = {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
};

/**
 * 一次工具调用(渠道形状归一后)。
 *
 * **没有 id**:渠道给的 id 是每次不同的无意义字节,进历史就等于进了档案与 digest 的路径;
 * 而 id 的唯一用途是让 assistant 与 `tool` 消息在**自己的历史里**配对,那一对 id 由历史构造处
 * 确定性派生(`call-<步号>`,见 `history.ts`)。所以这里只留「调了哪个工具、参数原文」。
 */
export type ToolCall = {
  readonly name: string;
  readonly argumentsJson: string;
};

/**
 * 自家历史里配对用的 id:确定性派生,一个会话内步号唯一。
 *
 * ── 为什么不用渠道给的 id ──
 *
 * 渠道 id 是每次不同的无意义字节(`call_1b5d910870c9444ca6fea2d4` / `chatcmpl-tool-97e8…`),
 * 进历史就进了档案与 digest 的路径:同一份会话重跑一次,`steps[i]` 的字节就不再相等。而 id 的
 * **唯一用途**是让 assistant 的 `tool_calls[i].id` 与 `tool` 消息的 `tool_call_id` 在自己的
 * 历史里配对——两处都由我们写,所以确定性的 `call-<步号>` 足够,且比渠道 id 更强:重跑可比。
 *
 * 真请求探针已验证:自己编的 `call-1` 被渠道接受(200),不配对的 id 与缺少 `id` 分别会
 * 静默接受与 400 `messages.2.tool_calls.0.id expected string`。
 */
export const toolCallIdOf = (step: number): string => `call-${String(step)}`;

/**
 * 同一轮里第 `index` 条调用的 id。
 *
 * 首条就是基准 id(它对应我们真正会执行的那一次),其余加上序号后缀——渠道不校验配对关系,
 * 但**要求每条都有 `id`**,而两条调用共用一个 id 会让工具消息的归属变得不可读。
 * `call-<step>` / `call-<step>-1` 这个形状已被真请求验证接受。
 */
export const toolCallIdAt = (base: string, index: number): string =>
  index === 0 ? base : `${base}-${String(index)}`;

/** 不收参数的那四个工具(`check` / `probe` / `evaluate` / `finish`)的参数 Schema:同一份,不手抄四遍。 */
const NO_PARAMETERS = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

/**
 * 七个工具,顺序固定(`bash` → `write` → `edit` → `check` → `probe` → `evaluate` → `finish`)。
 *
 * `write` / `edit` 紧跟在 `bash` 之后、排在 `check` 之前是有意的:它们是**产出脚本**的那两步
 * (整份写 / 多块改),后面三步都只是在看这份脚本。`probe` 排在 `check` 之后同样是有意的:它是
 * 「检查」的**运行期那一半**(`check` 是 tsc + 静态校验,看不到预算占用),两者相邻,模型按顺序
 * 读下来就是「先写 → 再改 → 先静态 → 再探预算 → 最后评测」。
 */
export const AGENT_TOOLS = [
  {
    name: "bash",
    description:
      "在沙箱里执行一条命令串。这是这一步的全部动作:整串交给一次 bash 执行,多行、`&&`、" +
      "`for … do … done`、heredoc 都按 bash 的规则走。工作目录是 /workspace(唯一可写),/contract 只读。",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "一条 bash 命令串,可以含换行。多行命令请写成一条命令串,不要拆成多次调用。",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "write",
    description:
      "把当前工作区的 /workspace/script.ts **整份覆盖**成本次给的 content。不传路径:工作区里只有这一个" +
      "固定文件,路径由宿主注入。旧内容一个字都不留——只想改几行请用 edit,那是唯一保留其余字节的写法。" +
      "成功回显两行:第一行是 Successfully wrote … (N chars, M lines).,第二行是这一版的版本指纹与相对上一版的" +
      "差异量——version: <N chars, M lines, sha 短码>;上一版 (<…>) → 这次 +A/-R 行(局部改动 / 部分重写 /" +
      "整份重写)。首版回 version: …(无上一版可 diff,这是首版),与上一版逐字相同时明说没改任何字节。" +
      "这些就是「我这次到底改了什么」的全部读数,不必回头 wc 或 grep 把自己刚写的文件再找一遍。" +
      "不收路径参数,计一步。",
    parameters: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "整份 script.ts 的新内容,逐字落盘,不做任何改写。",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },
  {
    name: "edit",
    description:
      "在当前的 /workspace/script.ts 上做**多块替换**:同一份快照上先匹配全部块,任一块对不上则整个调用" +
      "零改写(不会留下半改的文件,你可以从同一份快照重试)。每块给 {oldText, newText}。改 script.ts 的" +
      "行就用它,不要用 bash 里的 sed -i:sed -i 不命中时静默成功、命中多处只改第一处,两种你都看不出来。" +
      "sed -i 不命中时静默成功、命中多处只改第一处,两种你都看不出来。" +
      "删掉一整段就拿那几行当 oldText、newText 给空串:那一段整个被移除,文件里其余字节一个不动。" +
      "匹配先逐字,对不上再按行尾空白放宽一次(每行末尾的空格/制表、块两端多带或少带的空行不计较;" +
      "缩进一个不让,所以缩进要写对);每一级都要求恰好命中一处,命中多处不取第一处。" +
      "失败点名第几块与原因(block i: not found / matched 2x, ambiguous / overlaps),下一行再给定位提示" +
      "(第几行对不上、那行长什么样;缩进对不上时说两边各几个空格;歧义时各在哪几行),下一轮据此改那一块。" +
      "**交叉或嵌套的块会报 overlaps;区间相接的相连块是允许的,不用合并。**成功回显带改了几块与新的 (N chars, M lines);" +
      "靠行尾放宽命中的块另起一行点名是哪几块。" +
      "不收路径参数,计一步。",
    parameters: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          minItems: 1,
          description:
            "要替换的块,按数组顺序在同一份快照上逐块匹配;每块都必须恰好命中一处(逐字,或按行尾空白归一之后)。",
          items: {
            type: "object",
            properties: {
              oldText: {
                type: "string",
                description:
                  "要被换掉的原文,必须在文件里恰好命中一处;行尾空白与块两端的空行可以有不一致,缩进不行。",
              },
              newText: {
                type: "string",
                description: "替换上去的新文本。给空串就是删掉这一段(那一块区间整个被移除)。",
              },
            },
            required: ["oldText", "newText"],
            additionalProperties: false,
          },
        },
      },
      required: ["edits"],
      additionalProperties: false,
    },
  },
  {
    name: "check",
    description:
      "检查当前源码能否过类型检查与静态校验,回编译错误与契约错误码。" +
      "不收参数,计一步。它看不到运行期的预算占用——那要 probe。",
    parameters: NO_PARAMETERS,
  },
  {
    name: "probe",
    // 三个数都从 `@model-war/schema` 派生:前几场(`PROBE_MATCH_LIMIT`)、整张网格几场
    // (`TRIAL_MATCHES_PER_CANDIDATE`)与"另几场"(两者之差)。场序是「组合 → 地图」,
    // 所以前缀覆盖的是前若干个三选一组合 × 每张地图——组合与地图数也从网格常量取。
    description:
      `拿当前源码跑完整评测计划的**前 ${String(PROBE_MATCH_LIMIT)} 场**` +
      `(按「组合 → 地图」的场序取前缀,整张网格是 ${String(TRIAL_GRID_COMBO_COUNT)} 种三选一组合 × ` +
      `${String(TRIAL_GRID_MAP_NAMES.length)} 张地图),` +
      "回每一条预算轨的最坏占用读数(单 tick 控制流事件、单 tick API 调用、内存),每条都带「占上限的 X%」" +
      "与判定档(未越线 / 贴边),并带「第 N/" +
      `${String(PROBE_CALL_LIMIT)} 次」;而不是只回过或不过。` +
      `**这不等于整张 ${String(TRIAL_MATCHES_PER_CANDIDATE)} 场网格通过**:` +
      `另 ${String(TRIAL_MATCHES_PER_CANDIDATE - PROBE_MATCH_LIMIT)} 场仍可能越线,evaluate 会照旧拦下。` +
      "不收参数,计一步,不占 evaluate 的额度。",
    parameters: NO_PARAMETERS,
  },
  {
    name: "evaluate",
    description:
      `把当前源码编译并静态校验，通过后跑完整评测(${String(TRIAL_MATCHES_PER_CANDIDATE)} 场)。回执是紧凑的几行:` +
      `先头条(本次总分、名次积分平均与「第 N/${String(EVALUATE_CALL_LIMIT)} 次」),再一句**范围声明**` +
      "(这份回执已含总分、对差表与逐场一行,判这一版够不够用就到这里,不必回读观测文件)," +
      "然后是一行覆盖声明、一张表头只写一次的紧凑对差表(座位 × 地图,末列是相对上一次评测的 Δ积分)," +
      "以及每场一行的逐场(`场次 图 座位 名次 四方领土分 结束原因`)。最后一行指向 " +
      "/workspace/.observations/<n>.md,那里只剩最差三场(每场三栏明细)与口径尾注——" +
      "只在要看具体某一局出了什么事时才拿 sed -n 取那一小段(tail 取尾注),不要整读,也不要为了判这一版好坏去读。" +
      "前置检查不通过不扣额度，最后一次完整评测之后自动结束。" +
      `不收参数,计一步,而且每个会话总共只有${String(EVALUATE_CALL_LIMIT)}次——` +
      "这是你唯一能看见自己排第几的机会。",
    parameters: NO_PARAMETERS,
  },
  {
    name: "finish",
    description:
      "收工。调用它之后不会有下一轮:会话在这一步结束,成绩取你**均分最高**的那一版 evaluate(并列时取较晚的那一次)。" +
      "不是「最后写的那一版」:越改越差不会伤到你之前的成绩,但也不会自动帮你回滚。" +
      "不收参数,计一步。想收工就只发这一个调用,不要再夹一条 bash。",
    parameters: NO_PARAMETERS,
  },
] as const;

/**
 * 七个名字,**从 `AGENT_TOOLS` 派生**。
 *
 * 不手写第二份:声明的顺序与名字是真源,派生一次就够(两份会分叉的事实本仓一律不许留)。
 * 门禁那一侧按源码文本取名字,理由见头注「改常量写法就同步改门禁取法」。
 */
export type ToolName = (typeof AGENT_TOOLS)[number]["name"];

export const TOOL_NAMES: readonly ToolName[] = AGENT_TOOLS.map((tool) => tool.name);

/**
 * **宿主服务**那几个工具的名字:`bash` 之外的全部。
 *
 * 分界线只有一条:`bash` 由 loop 交给沙箱执行(「一步一次 `bash -c`」那条铁律的落点),
 * 其余六个由宿主分派。所以这一份是**派生值**,不手写第二份——手写的那一份会与声明分叉,而
 * 分叉的形状是「声明里加了工具、宿主不认」或反过来,两种都不报错。
 *
 * ── 它回答的是「走不走宿主」,不是「收不收参数」 ──
 *
 * 加了 `write` / `edit` 之后这份名单里**两种都有**:`check` / `probe` / `evaluate` / `finish`
 * 不收参数,`write` 收 `{content}`、`edit` 收 `{edits}`。两件事刻意分成两个函数:把「收不收参数」
 * 挤进这份名单,会让「新工具要不要纳入白名单」(有执行体)与「新工具要不要读 arguments」
 * (有参数面)被迫一起改,而它们本来可以各自独立错。收不收参数由 `acceptsArgumentsOf` 回答。
 *
 * 两处读它:dispatcher 的白名单(`host/dispatcher.ts`)与身份清单的 `services.tools`
 * (`identity.ts`)。
 */
export const HOST_SERVICE_TOOLS: readonly ToolName[] = TOOL_NAMES.filter((name) => name !== "bash");

/**
 * 这个工具收不收 `arguments`。
 *
 * 三个收:`bash` 收 `{command}`、`write` 收 `{content}`、`edit` 收 `{edits: [{oldText, newText}]}`
 * (或顶层摊开的 `{oldText, newText}`;形状判据在 `action.ts` 的 `argumentsOf`)。另外四个
 * (`check` / `probe` / `evaluate` / `finish`)做什么由「当前的 `/workspace/script.ts`」唯一决定,
 * 命令行没有可填的东西。带错了参数的那一次是
 * 一条**被拒的请求**:不执行、不耗配额(判据在 action 层,与 `host/dispatcher.ts` 的参数面同源)。
 */
export const acceptsArgumentsOf = (name: ToolName): boolean =>
  name === "bash" || name === "write" || name === "edit";
