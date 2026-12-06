/**
 * 动作解析的单测:收参数的三种形状与不收参数的形状各走一遍接受路径,四个拒绝路径,
 * 以及纠正消息的逐字自洽性。
 *
 * 断言的都是**回给模型的字面结论**(工具名与参数原文 / 纠正消息说了什么),不是内部步骤:
 * 解析器的全部作用就是把一串 `ToolCall` 变成这两种结论之一,中间过程没有第二个观察点。
 */

import { expect, it } from "vitest";

import { ACTION_REJECT_EXIT_CODE, ACTION_REJECT_REASONS, parseAction } from "./action.js";
import { TOOL_NAMES, type ToolCall, type ToolName } from "./tools.js";

const call = (name: string, args: unknown): ToolCall => ({
  name,
  argumentsJson: typeof args === "string" ? args : JSON.stringify(args),
});

/** 一条拒绝的解析结果,顺带钉住档名。 */
const rejectOf = (
  parsed: ReturnType<typeof parseAction>,
  reason: (typeof ACTION_REJECT_REASONS)[number],
): Extract<ReturnType<typeof parseAction>, { kind: "reject" }> => {
  if (parsed.kind !== "reject") throw new Error("期望被拒");
  expect(parsed.reason).toBe(reason);
  return parsed;
};

/** 纠正消息里「反例那一栏」的全部列表项(含它们缩进的样本行)。 */
const rejectLines = (correction: string): readonly string[] => {
  const lines = correction.split("\n");
  const start = lines.findIndex((line) => line.startsWith("❌ 反例"));
  return lines.slice(start + 1).filter((line) => line.startsWith("- "));
};

// ── 接受路径 ────────────────────────────────────────────────────────────────

it("bash:那条命令串原样交出去(含换行),`argumentsJson` 也原样保留", () => {
  const argumentsJson = '{"command":"ls /contract\\ncat /contract/README.md"}';
  const parsed = parseAction([{ name: "bash", argumentsJson }]);
  expect(parsed).toEqual({
    kind: "ok",
    tool: "bash",
    argumentsJson,
    command: "ls /contract\ncat /contract/README.md",
  });
});

it("check / probe / evaluate / finish:不收参数,空对象与空串两种形状都过", () => {
  for (const name of ["check", "probe", "evaluate", "finish"] as const) {
    expect(parseAction([call(name, {})])).toMatchObject({ kind: "ok", tool: name });
    // 空串是常见形状(不少渠道对不收参数的工具给的就是空串),它不是「坏 JSON」。
    expect(parseAction([{ name, argumentsJson: "" }])).toMatchObject({ kind: "ok", tool: name });
    expect(parseAction([{ name, argumentsJson: "  " }])).toMatchObject({ kind: "ok", tool: name });
    // 这四个工具**没有** `command` 这一格:它只对 `bash` 有意义。
    const parsed = parseAction([call(name, {})]);
    expect(parsed.kind === "ok" && "command" in parsed).toBe(false);
  }
});

it("write:收 `{content}`,原样交给执行体,没有 `command` 这一格", () => {
  const argumentsJson = '{"content":"export const name = \\"hi\\";\\n"}';
  const parsed = parseAction([{ name: "write", argumentsJson }]);
  expect(parsed).toEqual({ kind: "ok", tool: "write", argumentsJson });
  expect(parsed.kind === "ok" && "command" in parsed).toBe(false);

  // `additionalProperties: false` 的语义不放松:写错键名要被判死,而不是静默当成没写。
  // 两格都有来历:`file` 是「工作区拆成六个片段」那一版留下的(已撤),`force` 是「write 拦截」
  // 那一版留下的(也撤了)。两个逃生口都不在了,于是它们现在走的都是「多余键」这一档。
  for (const extra of [
    '{"content":"a","file":"combat.ts"}',
    '{"content":"a","force":true}',
    '{"content":"a","nonsense":1}',
  ]) {
    expect(
      rejectOf(parseAction([{ name: "write", argumentsJson: extra }]), "malformed-arguments"),
    ).toBeDefined();
  }
});

it("edit:规范形状 `{edits: [{oldText, newText}, …]}` 过,异形形状也过(归一在宿主 file-service)", () => {
  // 规范形状:块级细节(匹配不到 / 歧义 / 重叠)是**工具结果**,不是「没有动作」。
  expect(
    parseAction([call("edit", { edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] })]),
  ).toMatchObject({ kind: "ok", tool: "edit" });
  // `edits` 的值是 JSON 字符串或单个对象:它们只差一层归一,而那一层在宿主侧。
  // 在这里拒掉等于把「稍后会被 normalize 成合法数组」的调用判成没有动作。
  expect(parseAction([call("edit", { edits: '[{"oldText":"a","newText":"b"}]' })])).toMatchObject({
    kind: "ok",
    tool: "edit",
  });
  expect(parseAction([call("edit", { edits: { oldText: "a", newText: "b" } })])).toMatchObject({
    kind: "ok",
    tool: "edit",
  });
});

it("edit:顶层摊开的 `{oldText, newText}` 是合法形状,放行到宿主归一(不在这一层拒)", () => {
  // 少包一层是渠道上真的会出现的一种写法(pi 的 `prepareEditArguments` 就归一它)。在这一层
  // 判 `bad` 的后果是**这一步没有动作**:模型拿一条通用纠正、计一步,而它写的改法其实完全成立。
  expect(
    parseAction([call("edit", { oldText: "const a = 1;", newText: "const a = 2;" })]),
  ).toMatchObject({ kind: "ok", tool: "edit" });
  // 但**多余键**仍然拒:`additionalProperties: false` 的语义不因为放行异形而归零。
  // 摊开与 `edits` 并存也是多余键(声明里顶层只有 `edits` 一格):服务侧那条「两块都认」是
  // 执行侧契约更宽,不是这一层的判据。
  expect(
    rejectOf(
      parseAction([
        call("edit", { edits: [{ oldText: "a", newText: "b" }], oldText: "c", newText: "d" }),
      ]),
      "malformed-arguments",
    ).correction,
  ).toContain("`edit` 时给的 arguments");
  expect(
    rejectOf(
      parseAction([call("edit", { oldText: "a", newText: "b", path: "/etc/passwd" })]),
      "malformed-arguments",
    ).correction,
  ).toContain("`edit` 时给的 arguments");
});

it("edit:纯删段(`newText` 是空串)是合法形状——声明里那一格没有 `minLength`", () => {
  // 判据比声明严就是「声明撒谎」:模型照着 `{type: "string"}` 给空串,而这一层把它判成
  // `malformed-arguments`,连宿主都到不了。删掉一整段是最常见的行级改之一。
  expect(
    parseAction([call("edit", { edits: [{ oldText: "a\nb\n", newText: "" }] })]),
  ).toMatchObject({ kind: "ok", tool: "edit" });
  expect(parseAction([call("edit", { oldText: "a", newText: "" })])).toMatchObject({
    kind: "ok",
    tool: "edit",
  });
  // `oldText` 仍然必须非空:空串在文件里匹配每一处,无从定位。
  expect(
    rejectOf(
      parseAction([call("edit", { edits: [{ oldText: "", newText: "x" }] })]),
      "malformed-arguments",
    ).correction,
  ).toContain("`edit` 时给的 arguments");
});

// ── 拒绝路径 ────────────────────────────────────────────────────────────────

it("零次调用:只说了话,纠正消息说清「一次都没有」", () => {
  const parsed = rejectOf(parseAction([]), "no-tool-call");
  expect(parsed.correction).toContain("没有发起任何工具调用");
  expect(parsed.correction).toContain("**恰好一次**工具调用");
  expect(parsed.correction).toContain("计入步数");
});

it("多于一次调用:一次都不执行,纠正消息说清发起了几次", () => {
  const parsed = rejectOf(
    parseAction([call("bash", { command: "ls" }), call("bash", { command: "cat a" })]),
    "multiple-tool-calls",
  );
  expect(parsed.correction).toContain("发起了 2 次工具调用");
  // 处方要落在「怎么一次跑完」上,否则模型下一步只能再猜一次。
  expect(parsed.correction).toContain("同一条");
});

it("工具名不认识:点名那个名字,并列出声明的七个", () => {
  const parsed = rejectOf(parseAction([call("shell", { command: "ls" })]), "unknown-tool");
  expect(parsed.correction).toContain("`shell`");
  // 逐字对住声明:名字清单不手写第二份,否则它就是一句不会随时间更新的谎话。
  expect(parsed.correction).toContain("本会话声明的七个是");
  expect(parsed.correction).toContain(TOOL_NAMES.join(" / "));
});

it("坏参数那条反例把七个工具的处方都点名:没有工具被漏成「另外四个」", () => {
  const parsed = rejectOf(
    parseAction([{ name: "bash", argumentsJson: "{" }]),
    "malformed-arguments",
  );
  // 收参数的三条各自的参数格必须逐字在场——模型是靠这三个字面量照抄的。
  expect(parsed.correction).toContain('`{"command": "<一条命令串>"}`');
  expect(parsed.correction).toContain('`{"content": "<整份文件内容>"}`');
  expect(parsed.correction).toContain('{"edits"');
  // 不收参数的四个:一个不少地被点名为「不收参数」。
  for (const name of ["check", "probe", "evaluate", "finish"]) {
    expect(parsed.correction).toContain(`\`${name}\``);
  }
});

it("参数坏了:坏 JSON / 形状不符 / 多余键都归同一档,纠正消息带那串字节的开头", () => {
  for (const bad of [
    { name: "bash", argumentsJson: '{"command": }' },
    { name: "bash", argumentsJson: '{"command": ""}' },
    { name: "bash", argumentsJson: '{"command": "ls", "extra": 1}' },
    { name: "bash", argumentsJson: '{"cmd": "ls"}' },
    { name: "bash", argumentsJson: "[]" },
    { name: "check", argumentsJson: '{"command": "ls"}' },
    { name: "evaluate", argumentsJson: "{oops" },
  ] as const) {
    const parsed = rejectOf(parseAction([bad]), "malformed-arguments");
    expect(parsed.correction).toContain("arguments 不能用");
  }
  // 点名被拒的是哪个工具的那一串:不同工具的处方不同(一个要 `{command}`,一个不许带参数)。
  expect(
    rejectOf(parseAction([{ name: "check", argumentsJson: '{"x":1}' }]), "malformed-arguments")
      .correction,
  ).toContain("`check` 时给的 arguments");
  expect(
    rejectOf(parseAction([{ name: "bash", argumentsJson: "{oops" }]), "malformed-arguments")
      .correction,
  ).toContain("{oops");
});

it("write / edit 的坏形状与 bash 的坏形状同一档:归 `malformed-arguments`,纠正消息点到工具名", () => {
  const bad = [
    // write:多余键 / 缺 `content` / `content` 空串 / `content` 不是字符串。
    { name: "write", argumentsJson: '{"content": "a", "extra": 1}' },
    { name: "write", argumentsJson: '{"text": "a"}' },
    { name: "write", argumentsJson: '{"content": ""}' },
    { name: "write", argumentsJson: '{"content": 1}' },
    // `force` 出现时必须是布尔值(它是逃生口,不是可以猜的开关)。
    { name: "write", argumentsJson: '{"content": "a", "force": "yes"}' },
    // edit:顶层多余键 / `edits` 空数组 / 项缺 `newText` / 项多余键 / `edits` 是数字或 null /
    // 项不是对象 / 顶层键根本不是 `edits`。
    { name: "edit", argumentsJson: '{"edits": [{"oldText": "a", "newText": "b"}], "extra": 1}' },
    { name: "edit", argumentsJson: '{"edits": []}' },
    { name: "edit", argumentsJson: '{"edits": [{"oldText": "a"}]}' },
    { name: "edit", argumentsJson: '{"edits": [{"oldText": "a", "newText": "b", "x": 1}]}' },
    { name: "edit", argumentsJson: '{"edits": 3}' },
    { name: "edit", argumentsJson: '{"edits": null}' },
    { name: "edit", argumentsJson: '{"edits": true}' },
    { name: "edit", argumentsJson: '{"edits": ["a"]}' },
    { name: "edit", argumentsJson: '{"blocks": []}' },
  ] as const;
  for (const one of bad) {
    const parsed = rejectOf(parseAction([one]), "malformed-arguments");
    // 点名称**那一次调用的是哪个工具**:处方不同(一个要 `{content}`,一个要 `{edits}`)。
    expect(parsed.correction).toContain(`\`${one.name}\` 时给的 arguments`);
  }
});

// ── 对 `ToolName` 的**穷尽性**(不是标注)────────────────────────────────────
//
// `ActionParse.ok.tool` 已经是 `ToolName`。但「类型是 `ToolName`」只能证明值域收窄了,
// 证不了「每个工具都真的被认出来」:加第八个工具时声明与 `ToolName` 一起变宽,
// 而 `parseAction` 可以照旧不承认它——那条路只有在行为上才看得出来。
//
// 所以下面两条断言的是**行为**,并把「表必须穷尽」写成可执行的数字:表里缺一个工具时
// 长度与集合两条先红;重复项也红(集合相等挡不住重复,长度挡得住)。

/** 每个工具的一条**合法**调用。表本身按 `ToolName` 标注:加工具时它跟着变宽。 */
const ACCEPTED_CALLS: readonly { readonly name: ToolName; readonly argumentsJson: string }[] = [
  { name: "bash", argumentsJson: '{"command":"ls"}' },
  { name: "write", argumentsJson: '{"content":"x"}' },
  { name: "edit", argumentsJson: '{"edits":[{"oldText":"a","newText":"b"}]}' },
  { name: "check", argumentsJson: "{}" },
  { name: "probe", argumentsJson: "{}" },
  { name: "evaluate", argumentsJson: "{}" },
  { name: "finish", argumentsJson: "{}" },
];

it("每个声明的工具都至少有一条合法调用:那张表对 `TOOL_NAMES` 是穷尽的", () => {
  // 穷尽性的**可执行**半边:表长与集合都要对得上 `TOOL_NAMES`。没有这两条,下面 `it.each`
  // 只能证明「表里那几项通过」,而「表里为什么少了一项」没有任何东西问。集合相等同时挡住
  // 重复项:同一个名字写两遍时长度会多一,下标对不上。
  expect(ACCEPTED_CALLS.map((entry) => entry.name)).toHaveLength(TOOL_NAMES.length);
  expect(new Set(ACCEPTED_CALLS.map((entry) => entry.name))).toEqual(new Set(TOOL_NAMES));
});

it.each(ACCEPTED_CALLS)(
  "$name 的合法调用回归 `ok`,且 `tool` 逐字就是那个名字",
  ({ name, argumentsJson }) => {
    const parsed = parseAction([{ name, argumentsJson }]);
    // `tool` 逐字等于**那个名字**:回归一个 `ok` 但指向别的工具,比拒绝更坏——
    // 那会让后面的执行体拿到一个模型没有发起的动作。
    expect(parsed.kind === "ok" ? parsed.tool : parsed.kind).toBe(name);
    expect(parsed.kind === "ok" ? parsed.argumentsJson : undefined).toBe(argumentsJson);
  },
);

/**
 * 每个工具的一份**形状不符**的参数。写成 `Record<ToolName, string>` 而不是数组:
 * 加第八个工具时 `ToolName` 变宽,而对象字面量缺一个键会让 `tsc -b` 当场报错。
 */
const MALFORMED_CALLS: Readonly<Record<ToolName, string>> = {
  bash: '{"command":1}',
  write: '{"content":1}',
  edit: '{"edits":[]}',
  // 不收参数的那四个:带一个键就是带错了参数。
  check: '{"command":"ls"}',
  probe: '{"command":"ls"}',
  evaluate: '{"command":"ls"}',
  finish: '{"command":"ls"}',
};

it.each(TOOL_NAMES)("%s 的参数形状不符时归 `malformed-arguments`,并点名那个工具", (name) => {
  // 这一条补的是 **`tsc` 管不到的那一半**:`argumentsOf` 里的 switch 对 `ToolName` 穷尽,
  // 所以「加工具没加分支」会红;但「分支加上了、档判错了」(比如新工具落进了不收参数那四个)
  // 只有行为能发现。落错档的表现是这一句红:形状明显不符的调用居然回归了 `ok`。
  const parsed = rejectOf(parseAction([call(name, MALFORMED_CALLS[name])]), "malformed-arguments");
  // 纠正消息里逐字出现工具名:模型靠这一句知道是哪一次调用被拒了。
  expect(parsed.correction).toContain(`\`${name}\` 时给的 arguments`);
});

// ── 纠正消息的逐字自洽 ───────────────────────────────────────────────────────

it("纠正消息带逐字正例与逐字反例,并标出这一次踩到的是哪一种", () => {
  const parsed = rejectOf(parseAction([]), "no-tool-call");
  // 正例是逐字的、可直接照抄的:六个工具各一条。
  expect(parsed.correction).toContain(`bash {"command": "ls /workspace"}`);
  expect(parsed.correction).toContain('write {"content": ');
  expect(parsed.correction).toContain('edit {"edits": ');
  expect(parsed.correction).toContain("check {}");
  expect(parsed.correction).toContain("evaluate {}");
  expect(parsed.correction).toContain("finish {}");
  // 每条反例逐字在场——这是「拒过什么」的可读证据,不只是「格式不对」。
  expect(parsed.correction).toContain("我想先把 script.ts 读完");
  expect(parsed.correction).toContain('shell {"command": "ls /workspace"}');
  expect(parsed.correction).toContain('bash {"command": }');
  // 被点名的是零次那条,其余几条不带标记。
  expect(parsed.correction.match(/^- .*◀$/gmu)).toHaveLength(1);
  // 句子里的条数由数组长度生成:数一数消息真列了几条,那句话必须说同一个数。
  // 写死一个数字时,加第五种会让这句话变成谎话,而没有任何断言会红——这一条就是那条断言。
  const listed = rejectLines(parsed.correction).length;
  expect(listed).toBe(ACTION_REJECT_REASONS.length);
  expect(parsed.correction).toContain(`${String(listed)} 种都会被拒`);
});

it("四档各有各的逐字反例:◀ 只会标在这一次踩到的那种上", () => {
  const cases = [
    [parseAction([]), "no-tool-call"],
    [parseAction([call("bash", { command: "ls" }), call("check", {})]), "multiple-tool-calls"],
    [parseAction([call("nope", {})]), "unknown-tool"],
    [parseAction([{ name: "bash", argumentsJson: "{" }]), "malformed-arguments"],
  ] as const;
  for (const [parsed, reason] of cases) {
    const rejectedOne = rejectOf(parsed, reason);
    // 恰好一条被标;标的那一条在反例表里排第 (档名在枚举里的下标 + 1) 位。
    const marked = rejectLines(rejectedOne.correction).filter((line) => line.endsWith("◀"));
    expect(marked).toHaveLength(1);
    expect(rejectLines(rejectedOne.correction).indexOf(marked[0]!)).toBe(
      ACTION_REJECT_REASONS.indexOf(reason),
    );
  }
});

it("「没有动作可执行」的退出码仍是 64", () => {
  expect(ACTION_REJECT_EXIT_CODE).toBe(64);
});
