/**
 * 一步的**形状**:bwrap 的参数表与那层 `ulimit` 包装。纯函数,不 spawn 任何东西。
 *
 * ── 每一步都是一次 `bwrap` 调用,不是「进一个沙箱」 ──
 * 根文件系统从空开始(`--tmpfs /`),宿主根目录一个 inode 都不出现;只 `--ro-bind` 进入库
 * rootfs 的 `bin/` 与 `contract/`,再 `--bind` 进这一步的工作区。于是「可见面」不是「把宿主的
 * `/bin` 裁掉」,而是从空根里长出白名单——「绝对路径能绕过 PATH 白名单」这个问题结构上不存在。
 * 依据见 `docs/adr/0033-sandbox-executor.md`。
 *
 * ── `/dev` 与 `/proc` 为什么在挂载面上 ──
 * 这两条是 ADR 里「内容物入库、不从宿主借」的**例外**,理由是它们不是宿主的内容物,是内核提供
 * 的伪文件系统:
 *
 * - `--dev /dev`:模型写的命令里 `2>/dev/null` 极其常见(观测形态决定了它会出现),
 *   没有 `/dev/null` 的命令会**因为沙箱缺一个空设备而失败**,失败原因与模型的策略无关——那是
 *   最难归类的一类噪声。bwrap 的 `--dev` 建的是一份最小设备集(null/zero/full/random/tty…),
 *   不 bind 宿主 `/dev` 的任何东西。
 * - `--proc /proc`:挂的是**为这个新 PID 命名空间新建的 procfs**,宿主进程在里面不可见
 *   (看不到宿主 pid,`/proc/1` 是沙箱自己的 init)。它给的是 `ulimit` 包装、`bash` 与 coreutils
 *   的常规自查(`/proc/self/*`)所需的那一层;不给的话,有些命令会以「机器坏了」的样子失败。
 *
 * 两条都不引入任何宿主字节,所以「内容物可钉」这条性质不受影响;它们也不提供第二个可写面
 * (`/proc` 是只读语义的伪文件系统,`/dev` 由内核管)。**故意不挂 `/tmp`**:可写面只许
 * `/workspace` 一个,多一个临时目录就多一条「成绩取最后一次 evaluate 的版本」失效的路径。
 *
 * ── 为什么 `ulimit` 是必须项,而不是加固项 ──
 * PID 命名空间只限制进程的**可见性**,不限制**数量**:一个 fork bomb 在沙箱里照样能把宿主吃穿。
 * bwrap 本身没有任何资源限制选项(上游的结论是「用 prlimit」),所以每步 shell 外面必须包一层
 * `ulimit`。它的边界要说清:rlimit 是**逐进程**额度,不是聚合额度,`N` 个子进程各有一份额度——
 * 它把「一次炸穿」降级成「炸得慢一点」,不是根除(ADR-0033 残余风险 1)。
 */

/** 单步的资源额度。三个都是「逐进程」额度,see 头注。 */
export type StepLimits = {
  /** `ulimit -u`:同一 uid 的进程数上限。挡 fork bomb 的第一层。 */
  readonly processes: number;
  /** `ulimit -v`:地址空间上限(KiB)。挡「一次吃满内存」。 */
  readonly addressSpaceKib: number;
  /** `ulimit -t`:CPU 秒上限。挡「一步里算满整台机器」。 */
  readonly cpuSeconds: number;
};

/**
 * 取值。三者都是**上限**而不是预算:模型正常使用远低于它们,撞上它们说明这一步在做不该做的事。
 *
 * - `processes = 256`:一次 `bash -c` 正常起不到十个进程;256 足够管道与子 shell,又远小于
 *   「把宿主 fork 穿」的量级。
 * - `addressSpaceKib = 1 GiB`:静态 bash + 四个 coreutils 的常驻是 MB 级;1 GiB 给足
 *   `sort`/`grep` 处理大文件的余量,又挡住「一次 malloc 把宿主换页打满」。
 * - `cpuSeconds = 60`:单进程 CPU 秒。它的作用是「一步里不许算满 60 秒的 CPU」,与宿主侧的
 *   墙钟上限互补(墙钟挡的是 IO 等待与多个子进程,CPU 秒挡的是单进程死算)。
 */
export const STEP_LIMITS: StepLimits = {
  processes: 256,
  addressSpaceKib: 1_048_576,
  cpuSeconds: 60,
};

/** 设置限额失败时这一步的退出码:与「命令自己失败」分开,便于报告把基础设施问题挑出来。 */
export const LIMIT_FAILURE_EXIT_CODE = 125;

/** 分段回显的固定前缀。模型与测试都认这一个字面量,不各写一份。 */
export const SEGMENT_REPORT_PREFIX = "[分段]";

/** 一步里最多单列几处失败。超过的折成末尾一行计数(理由见 `segmentWrapper` 头注「节流」)。 */
export const SEGMENT_REPORT_LIMIT = 4;

/** 单列一处失败时,把那段命令原文截到多少个字符(多行折成一行)。 */
export const SEGMENT_COMMAND_CHARS = 100;

/**
 * 包住每步 shell 的那层 `bash -c` 前言:三条 `ulimit` + 一次 `exec`。
 *
 * 三条 `ulimit` 任一失败即退出 `LIMIT_FAILURE_EXIT_CODE`——**不 `|| true`**:限额是必须项,
 * 静默降级等于让「沙箱有资源上限」这句话在某台机器上悄悄变成假话,而门禁看不出来。
 *
 * `exec` 换掉外层 shell:多留一层 `bash` 会让 `ulimit -u` 的额度被外层进程占去一份,而且
 * 信号会多一跳(`--new-session` 下的进程组语义要尽量简单)。**这一条没动**:分段埋点装在
 * `exec` 进来的那个 shell 里(`segmentWrapper`),这一步仍然是一个进程。
 *
 * 两段文本都走**位置参数**(`$1` 是分段壳、`$2` 是模型命令),不拼进 `-c` 的脚本文本:
 * 拼进去就要付一层转义,而转义一错,「模型写的命令」与「真正跑的命令」就不再同源。
 * `$0` 仍是 `/bin/bash`(与没有埋点时逐字一致):模型命令里若引用 `$0`,读到的没变。
 */
export const stepPrelude = (limits: StepLimits): string =>
  [
    `ulimit -u ${String(limits.processes)} || { printf 'sandbox: 无法设置单步进程数上限\\n' >&2; exit ${String(LIMIT_FAILURE_EXIT_CODE)}; }`,
    `ulimit -v ${String(limits.addressSpaceKib)} || { printf 'sandbox: 无法设置单步地址空间上限\\n' >&2; exit ${String(LIMIT_FAILURE_EXIT_CODE)}; }`,
    `ulimit -t ${String(limits.cpuSeconds)} || { printf 'sandbox: 无法设置单步 CPU 秒上限\\n' >&2; exit ${String(LIMIT_FAILURE_EXIT_CODE)}; }`,
    `exec /bin/bash -c "$1" /bin/bash "$2"`,
  ].join("\n");

/**
 * 分段壳:在**同一个 shell**里跑模型命令,并把「哪一处失败」记下来。
 *
 * ── 为什么埋点必须在 shell 里,不能宿主侧切串 ──
 *
 * 宿主拿到的是整串加上一个最终退出码。要答「哪一段退 1」,宿主只能自己按引号/heredoc 切分
 * 那段原文——那是第二个切分口径(与 bash 的不一致时报告会指错段),而且事后切分无法知道
 * `&&` 短路之后哪几段**真的跑过**。所以埋点只能落在 shell 自己身上:`eval` 在同一进程里执行
 * 命令,`trap … ERR` 当场接住失败。
 *
 * ── 「一处失败」的定义(回显口径的唯一真源) ──
 *
 * 判据就是 bash 自己的 `ERR` 语义:一次**失败且没有被 shell 吃掉**的命令执行。于是 `if` / `while`
 * 的条件、`||` 的左操作数、`&&` 的非末位命令都不算——那些失败是模型主动处理的分支。
 *
 * ── `a && b` 里 `a` 失败:这里**不**逐个点它(结论,不是缺陷) ──
 *
 * 那是 bash 的 ERR 语义本身的一条例外(`&&` 左操作数不会被 ERR 接住),所以 `false && echo hi`
 * 的整串退出码是 1 而 `$BASH_COMMAND` 仍是 `eval …`——埋点看到的只是「整串 1,没有哪一处自己
 * 失败」。这种串因此只在末尾的 EXIT 汇总里得到那一句。
 *
 * **为什么不改成逐个点出来**:唯一能逐条命令观测到的钩子是 `DEBUG` trap,而它会在 `if` 的条件、
 * `for` 的行、`||` 的右操作数上各触发一次——要从中挑出「模型该看见的那一处失败」,就得在这里
 * 重建一份「哪一段算独立命令」的判据。那就是**第二个切分口径**(与 bash 自己的不一致时报告会
 * 指错段),而票 16 已经明确否掉这条路:埋点只能落在 shell 自己的 `ERR` 语义上。所以这里的取舍
 * 是「沿用 bash 语义、少报一种」,不是「漏了一个判据」。模型侧的处方写在 `prompts/agent.md`:
 * 要看见前段失败,就别把关键的那一段放进 `&&` 的左操作数(`a; b` 与 `a || true` 都会如实点名)。
 *
 * 于是三件主诉各自有回显:
 *
 * - `a; b` 里 `a` 失败、`b` 成功:整串退出码 0(被洗白),但 `a` 那处照样一行;
 * - `sed … && grep 没命中`:整串 1,回显点名 `grep`——不是 `sed`;
 * - heredoc / `for` / 多行:整段仍是 bash 自己跑一遍,回显只是其中每处失败各一行
 *   (**不按 `&&` / `;` 切块、不重跑**)。
 *
 * 行里的 k 是「这一步里第几处失败」,不是原文里的位置:位置在 heredoc / `for` / `if` 里没有
 * 唯一含义,「第几处失败」在任何形状下都只有一种读法。
 *
 * ── 回显走 fd 3,不走 fd 2 ──
 *
 * `exec 3>&2` 先把 stderr 复制一份,分段行写 fd 3。模型写 `2>/dev/null` 或 `exec 2>/dev/null`
 * 时,只静音它自己的诊断,**静音不掉「哪一处失败了」**。字节落到宿主的 stderr 管道,
 * `SandboxStepResult` 仍是两路(不开第三路通道)。
 *
 * ── 为什么整个壳挤在一行里 ──
 *
 * `eval` 的 `$LINENO` 接着它所在的脚本文本数下去。壳占几行,模型就会把语法错误的行号读成
 * 偏移后的值——写多行命令的人下一轮会按那个行号去 `sed -n` 不存在的行。壳挤在一行、放在
 * 脚本第 1 行,`eval` 里的错误行号就与模型自己写的行号逐个对齐(实测 `if then` 在第 3 行
 * 就报第 3 行)。源码这边用数组拼接保持可读,交出去的是一行。
 *
 * ── 节流:全绿一个字节都不加 ──
 *
 * `for` 循环体里失败 32 次会打 32 行,而 stderr 的观测上限是 4 KiB(之后更紧)。所以单列
 * `SEGMENT_REPORT_LIMIT` 处,其余折成末尾一行计数;一处失败也没有时**一行都不写**——
 * 全绿的步骤回显与没有埋点时逐字相同。
 */
export const segmentWrapper = (): string =>
  [
    // 分段行的出口:stderr 的一份副本,模型的重定向动不到它。
    "exec 3>&2",
    "__mw_failed=0",
    "__mw_shown=0",
    // 命令原文折成一行并截断:回显要短,而模型认得出自己写的那一段就够。
    `__mw_text() { local text=$1; text=\${text//$'\\n'/ }; if [ "\${#text}" -gt ${String(SEGMENT_COMMAND_CHARS)} ]; then printf '%s…' "\${text:0:${String(SEGMENT_COMMAND_CHARS)}}"; else printf '%s' "$text"; fi; }`,
    // `ERR` 处理函数:记一处、最多单列 `SEGMENT_REPORT_LIMIT` 行。
    // `eval` 自己也会报一次(它把内层失败原样交出来):那一处不是「模型的一处失败」,丢掉。
    // 处理函数自己不失败:`set -e` 下返回非零会把整步的语义改成「trap 决定是否退出」。
    `__mw_on_err() { local status=$?; if [ "$BASH_COMMAND" = 'eval "$__mw_command"' ]; then return 0; fi; __mw_failed=$((__mw_failed + 1)); if [ "$__mw_shown" -lt ${String(SEGMENT_REPORT_LIMIT)} ]; then __mw_shown=$((__mw_shown + 1)); printf '${SEGMENT_REPORT_PREFIX} 第 %s 处失败 (%s) 退 %s\\n' "$__mw_shown" "$(__mw_text "$BASH_COMMAND")" "$status" >&3; fi; return 0; }`,
    // `EXIT` 汇总:被节流掉的那几处、以及两种「退出码与分段对不上」的情况各说一句。
    `__mw_on_exit() { local status=$?; if [ "$__mw_failed" -gt "$__mw_shown" ]; then printf '${SEGMENT_REPORT_PREFIX} 另有 %s 处退非零未列出(整串退出码 %s)\\n' "$((__mw_failed - __mw_shown))" "$status" >&3; fi; if [ "$__mw_failed" -gt 0 ] && [ "$status" -eq 0 ]; then printf '${SEGMENT_REPORT_PREFIX} 整串退出码 0:上面那几处失败不在末尾,没有让这一步失败。\\n' >&3; fi; if [ "$__mw_failed" -eq 0 ] && [ "$status" -ne 0 ]; then printf '${SEGMENT_REPORT_PREFIX} 整串退出码 %s,但没有哪一处自己失败(来自 \`&&\` 短路处,或命令自己 exit)。\\n' "$status" >&3; fi; return 0; }`,
    "trap '__mw_on_err' ERR",
    "trap '__mw_on_exit' EXIT",
    // 先把命令接过来,再清空位置参数:`$#` / `$1` 在模型命令里与没有埋点时一致(都是 0 / unset)。
    "__mw_command=$1",
    "set --",
    // 最后一句就是模型命令。它跑在**当前** shell 里:`eval` 不新起进程,不重跑。
    `eval "$__mw_command"`,
  ].join("; ");

/** 一步要执行什么、在哪儿执行、rootfs 在哪。 */
export type StepCommand = {
  /** 模型写的那段 shell 原文,整块交给 `bash -c`。 */
  readonly command: string;
  /** 这一步 bind 成 `/workspace` 的宿主目录(一个会话一份,由宿主持有)。 */
  readonly workspaceDir: string;
  /** 入库 rootfs 的宿主路径(它的 `bin/` 与 `contract/` 被挂成 `/bin` 与 `/contract`)。 */
  readonly rootfsDir: string;
  /** 覆盖单步额度(默认 `STEP_LIMITS`)。 */
  readonly limits?: StepLimits;
};

/**
 * 一步的 bwrap 参数表(不含 `bwrap` 自己那个路径)。
 *
 * 顺序有意义:先 `--tmpfs /` 把根换成空 tmpfs,再往里 bind;`--dev`/`--proc` 必须排在 tmpfs
 * 之后。命名空间那几条排在挂载之后只是为了读起来像一句「先有世界、再隔离世界」,对 bwrap 而言
 * 顺序无关。
 */
export const bwrapArgv = (command: StepCommand): readonly string[] => [
  // ── 空根,再长出白名单 ──
  "--tmpfs",
  "/",
  "--ro-bind",
  `${command.rootfsDir}/bin`,
  "/bin",
  "--ro-bind",
  `${command.rootfsDir}/contract`,
  "/contract",
  // 唯一可写面:这一步的工作区(同一个会话的所有步共用同一个宿主目录)。
  "--bind",
  command.workspaceDir,
  "/workspace",
  // 内核提供的两份伪文件系统(理由见头注):不是宿主内容物。
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--chdir",
  "/workspace",
  // ── 隔离四件:命名空间、能力、会话、随父死 ──
  "--unshare-user",
  "--unshare-pid",
  "--unshare-ipc",
  "--unshare-uts",
  "--unshare-net",
  "--unshare-cgroup-try",
  "--cap-drop",
  "ALL",
  "--new-session",
  "--die-with-parent",
  // ── 环境:清空宿主环境(含凭证),只留 PATH 与 HOME ──
  "--clearenv",
  "--setenv",
  "PATH",
  "/bin",
  // bash 没有 HOME 时 `cd ~` 会落到 `/`(roots 的 home),把它指到工作区,免得模型为这件事付一步。
  "--setenv",
  "HOME",
  "/workspace",
  // ── 每步的 shell:限额包装 + 两段位置参数(分段壳、命令原文) ──
  "/bin/bash",
  "-c",
  stepPrelude(command.limits ?? STEP_LIMITS),
  // `bash -c <prelude> <$0> <$1> <$2>`:两段文本都走位置参数,不拼进脚本文本——省掉两层转义。
  // `$0` 仍钉成 `/bin/bash`:它与没有埋点时逐字一致,模型命令里引用 `$0` 读到的没变。
  "/bin/bash",
  segmentWrapper(),
  command.command,
];

/**
 * 最小冒烟调用的参数表(preflight 用):与上面同一条形状,只是不挂工作区、不跑用户命令。
 *
 * 它刻意复用同一批隔离参数,不用一条「更简单」的调用:preflight 要证明的正是**这一套参数**
 * 在这台机器上成立;换一套去证明,证明的是另一件事。
 */
export const preflightArgv = (rootfsDir: string): readonly string[] => [
  "--tmpfs",
  "/",
  "--ro-bind",
  `${rootfsDir}/bin`,
  "/bin",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--unshare-user",
  "--unshare-pid",
  "--unshare-ipc",
  "--unshare-uts",
  "--unshare-net",
  "--unshare-cgroup-try",
  "--cap-drop",
  "ALL",
  "--new-session",
  "--die-with-parent",
  "--clearenv",
  "--setenv",
  "PATH",
  "/bin",
  "/bin/bash",
  "-c",
  "printf %s preflight-ok",
];
