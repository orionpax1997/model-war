/**
 * 一步的**形状**:bwrap 参数表与 `ulimit` 包装。纯函数,不 spawn、不需要内核能力。
 *
 * ── 为什么这些断言值得写 ──
 * 参数表是这条沙箱的**全部隔离内容**:少一条 `--unshare-net`,沙箱就有网;少一条
 * `--cap-drop ALL`,命名空间里就有全部 capability;把命令拼进脚本字符串而不是走位置参数,
 * 一层转义就会让「模型写的命令」与「真正跑的命令」不再逐字节同源。这些都不会以「命令失败」
 * 的形式出现,只会以「隔离没生效」的形式出现——而那正是最难在事后发现的一类。
 *
 * 真跑内核的那部分(可用性 / 无网络 / 后台进程回收)在 `pnpm run verify:kernel`:它需要非特权
 * user namespace,不属于常跑链的依赖。
 */

import { describe, expect, it } from "vitest";

import {
  SEGMENT_COMMAND_CHARS,
  SEGMENT_REPORT_LIMIT,
  SEGMENT_REPORT_PREFIX,
  bwrapArgv,
  preflightArgv,
  STEP_LIMITS,
  segmentWrapper,
  stepPrelude,
  type StepCommand,
} from "./argv.js";

const rootfsDir = "/repo/packages/gen/sandbox-rootfs";
const workspaceDir = "/tmp/ws";

const argvOf = (command = "echo hi"): readonly string[] =>
  bwrapArgv({ command, workspaceDir, rootfsDir } satisfies StepCommand);

/** 某个选项后面跟着的参数(取第一次出现)。找不到时返回 `undefined`。 */
const valueAfter = (argv: readonly string[], flag: string): string | undefined => {
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
};

describe("一步的 bwrap 参数表", () => {
  it("根从空的 tmpfs 开始:第一个动作必须是 --tmpfs /", () => {
    // 顺序不是排版偏好:先 `--tmpfs /` 才谈得上「往里 bind 什么」;反过来的话宿主根会先在场,
    // 「可见面是从空根里长出白名单」这句话就不成立了。
    expect(argvOf().slice(0, 2)).toEqual(["--tmpfs", "/"]);
  });

  it("只从入库 rootfs 挂 bin/ 与 contract/,并把工作区 bind 成唯一可写面", () => {
    const argv = argvOf();
    expect(valueAfter(argv, "--ro-bind")).toBe(`${rootfsDir}/bin`);
    expect(argv[argv.indexOf("--ro-bind") + 2]).toBe("/bin");
    const contractAt = argv.indexOf("--ro-bind", argv.indexOf("--ro-bind") + 1);
    expect(argv[contractAt + 1]).toBe(`${rootfsDir}/contract`);
    expect(argv[contractAt + 2]).toBe("/contract");
    expect(valueAfter(argv, "--bind")).toBe(workspaceDir);
    expect(argv[argv.indexOf("--bind") + 2]).toBe("/workspace");
    // 唯一可写面:表里只有一个 `--bind`(其余挂载都是 `--ro-bind` / 伪文件系统)。
    expect(argv.filter((item) => item === "--bind")).toHaveLength(1);
    expect(argv).not.toContain("/tmp");
  });

  it("不 bind 宿主 /usr、/lib、/bin:宿主根目录一个 inode 都不出现", () => {
    const argv = argvOf();
    // 挂载源只有三样:入库 rootfs 的 bin/、它的 contract/、这一步的工作区。宿主目录一个都不在。
    const sources = argv.flatMap((item, index) =>
      item === "--ro-bind" || item === "--bind" ? [argv[index + 1] ?? ""] : [],
    );
    expect(sources).toEqual([`${rootfsDir}/bin`, `${rootfsDir}/contract`, workspaceDir]);
    for (const hostPath of ["/usr", "/lib", "/lib64", "/bin", "/etc"]) {
      expect(sources, `${hostPath} 出现在挂载源里`).not.toContain(hostPath);
    }
    // 容器里的 `/bin` 出现两次,两处都是**目标**而不是源:挂载点,以及 PATH 的值。
    expect(argv.filter((item) => item === "/bin")).toHaveLength(2);
    expect(valueAfter(argv, "--setenv")).toBe("PATH");
    expect(argv[argv.indexOf("--setenv") + 2]).toBe("/bin");
  });

  it("六个命名空间、能力清零、新会话、随父死、环境清空,一条不少", () => {
    const argv = argvOf();
    for (const flag of [
      "--unshare-user",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-net",
      "--unshare-cgroup-try",
      "--new-session",
      "--die-with-parent",
      "--clearenv",
    ]) {
      expect(argv, `${flag} 缺了`).toContain(flag);
    }
    expect(valueAfter(argv, "--cap-drop")).toBe("ALL");
    // 环境只有 PATH 与 HOME 两条:宿主环境变量(含凭证)一条都不漏进来。
    expect(argv.filter((item) => item === "--setenv")).toHaveLength(2);
    expect(valueAfter(argv, "--setenv")).toBe("PATH");
    expect(valueAfter(argv, "--chdir")).toBe("/workspace");
  });

  it("命令原文走位置参数,不拼进脚本字符串", () => {
    // 命令里带引号、分号、`$()`:整段必须原样是**一个** argv 元素。拼进 `bash -c` 的脚本文本
    // 就要付一层转义,而转义一错,「模型写的命令」与「真正跑的命令」就不再同源。
    const command = `echo "a b"; printf '%s\\n' $(date +%s)`;
    const argv = argvOf(command);
    expect(argv.at(-1)).toBe(command);
    // ── 最后五个元素定形:两段位置参数(分段壳 → 命令原文),`$0` 仍是 `/bin/bash` ──
    // `$0` 与没有埋点时一致:模型命令里引用 `$0` 读到的没变。
    expect(argv.at(-2)).toBe(segmentWrapper());
    expect(argv.at(-3)).toBe("/bin/bash");
    expect(argv.at(-4)).toBe(stepPrelude(STEP_LIMITS));
    expect(argv.at(-5)).toBe("-c");
    expect(argv.at(-6)).toBe("/bin/bash");
  });

  it("每步的 shell 外面包着三条 ulimit", () => {
    const prelude = stepPrelude({ processes: 10, addressSpaceKib: 2048, cpuSeconds: 3 });
    expect(prelude).toContain("ulimit -u 10");
    expect(prelude).toContain("ulimit -v 2048");
    expect(prelude).toContain("ulimit -t 3");
    // 限额设不上时不许静默继续:退出码与「命令自己失败」分开。
    expect(prelude).toContain("exit 125");
    expect(prelude).not.toContain("|| true");
    // `exec` 换掉外层 shell:不多留一层 `bash` 占额度、不隔第二层传信号。
    // 两段文本(分段壳、命令原文)都走位置参数,`$0` 仍是 `/bin/bash`。
    expect(prelude.trimEnd().endsWith(`exec /bin/bash -c "$1" /bin/bash "$2"`)).toBe(true);
  });

  it("分段壳单行交付,但内容查得到:分四类断言,删一条就红", () => {
    // ── 这个壳是「哪一段失败了」的唯一埋点,它自己也是最好改坏的东西。──
    //
    // 一行形状不是排版:壳占几行,`eval` 的 `$LINENO` 就往后偏几行,模型按行号去 `sed -n` 就会
    // 读不到。所以断言分四组,每组盯一件事:
    // 1. 交付形态(单行、不丢规则);2. 每条规则各自在场;3. 阈值从常量来;4. 命令跑在同一 shell。
    const wrapper = segmentWrapper();
    expect(wrapper).not.toContain("\n");

    // 1. 回显走 fd 3(stderr 的副本):模型自己的 `2>/dev/null` 静音不到它。
    expect(wrapper).toContain("exec 3>&2");
    // 2. `ERR` 收失败、`EXIT` 做汇总:两半个埋点各一直在场。
    expect(wrapper).toContain("trap '__mw_on_err' ERR");
    expect(wrapper).toContain("trap '__mw_on_exit' EXIT");
    // 3. 回显前缀与节流阈值都从常量取(不是抄进字面量)。
    expect(wrapper).toContain(SEGMENT_REPORT_PREFIX);
    expect(wrapper).toContain(String(SEGMENT_REPORT_LIMIT));
    expect(wrapper).toContain(String(SEGMENT_COMMAND_CHARS));
    // 4. 最后一句就是模型命令,而且它跑在**当前** shell:`eval`,不新起进程、不重跑。
    expect(wrapper.endsWith('eval "$__mw_command"')).toBe(true);
    // 5. 位置参数先收再清:`$#` / `$1` 在模型命令里与旧写法一致(0 / unset)。
    expect(wrapper).toContain("__mw_command=$1");
    expect(wrapper).toContain("set --");
    // 6. `eval` 自身失败不重复计一处(`ERR` 会把内层失败再报一遍)。
    expect(wrapper).toContain('if [ "$BASH_COMMAND" = \'eval "$__mw_command"\' ]');
  });

  it("preflight 的最小调用复用同一批隔离参数(不是一套「更简单」的)", () => {
    const argv = preflightArgv(rootfsDir);
    for (const flag of ["--unshare-user", "--unshare-net", "--cap-drop", "--die-with-parent"]) {
      expect(argv).toContain(flag);
    }
    // 它不挂工作区:自证只问「命名空间建不建得起来」,不碰这一步要写的东西。
    expect(argv).not.toContain("--bind");
    expect(argv.at(-2)).toBe("-c");
    expect(argv.at(-1)).toContain("preflight-ok");
  });
});
