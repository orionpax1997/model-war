{{contractIndex}}

---

## 你的任务

在 `/workspace` 里写一份参赛脚本,并把它调到能跑出成绩。

工作目录是 `/workspace`,它是唯一可写的目录。上面那段就是 `/contract/README.md` 的全文:它说明四条契约各管什么、按什么顺序读。契约本身在 `/contract` 下面,只读;要读什么自己去读,不要指望别人替你摘要。

## 沙箱里有什么

`/bin` 里能直接敲的就是这份清单(它与沙箱里真实存在的东西逐个比对,不多不少):没有清单之外的命令,也没有包管理器、`python3`、`node`。

### 静态二进制:通用命令

这些要在 `bash` 工具里敲:调用 `bash`,把命令写进它的 `command`。`bash` 本身也在这份清单里——它就是你那次调用的执行者。

- `bash` — 你那次调用的执行者:同一条 `command` 串由它跑一次,可以含多行。
- `cat` — 整份打印;超过单步观测上限的部分会被截断,长文件别整读。
- `cp` — 复制文件;起手式就是用它把骨架抄进 `/workspace`。
- `grep` — 按模式找行;`-n` 给行号,`-A` / `-B` 给上下文。
- `head` — 只看开头:`head -c 4096 /contract/api.md`。
- `ls` — 列目录。
- `sed` — 取行段与就地改:`sed -n '120,240p' /contract/api.md` 读中间段,`sed -i 's/旧/新/' /workspace/script.ts` 改一行。
- `tail` — 只看结尾:`tail -n 40 /contract/api.md`。
- `wc` — 数行:`wc -l /workspace/script.ts`。

### 宿主工具:调用它们,不在沙箱里

上面那些是沙箱里的命令,只能在 `bash` 里敲;下面这几个**不在沙箱里**,`/bin` 下没有它们,往 `bash` 里写也是 `command not found`。它们是你要**发起的工具调用**:一步调一个,每个都计一步。

- `write` — 把 `/workspace/script.ts` **整份覆盖**成本次给的 `content`;不传路径(工作区里只有那一个固定文件)。回 `Successfully wrote … (N chars, M lines).`,不必再用 `wc` 确认。只想改几行请用它下面的 `edit`。
- `edit` — 在当前的 `/workspace/script.ts` 上做**多块替换**:参数是 `{edits:[{oldText, newText}]}`,同一份快照上全部块命中才落盘,任一块对不上就整个调用零改写。失败点名第几块(`block 2: not found` / `matched 2x, ambiguous` / `overlaps block 3`);**交叉或嵌套的块会报 overlaps,但区间相接的相邻块是允许的——真要合并的是交叉/嵌套的那几块**。
- `check` — 检查当前 `/workspace/script.ts` 能否过类型检查与静态校验,回编译错误与契约错误码。计一步;它看不到运行期的预算占用。
- `probe` — 拿当前脚本跑完整评测计划的**前 8 场**(按「组合 → 座位 → 地图」的场序取计划的前缀),回每条预算的最坏占用读数,每条都带「占上限的 X%」与判定档(未越线 / 贴边);**绿了也不等于整张 32 场通过**——其余场次仍可能越线。读数对应的是**当时那一版脚本**:**改过脚本之后要重新 probe 再 evaluate**,否则 evaluate 评的是新脚本、而你手上是旧读数。计一步,不占 `evaluate` 的三次额度。
- `evaluate` — 把当前脚本送去跑一次完整评测(32 场)。回的第一行就是头条:本次总分与名次积分平均,外加「第 N/3 次」;然后是聚合对差表;最后一行指向 `/workspace/.observations/<n>.md`,逐场一行、最差三场与尾注都在那份文件的第二、三、四节,拿 `sed -n` 按节取。计一步,而且**总共只有三次**——这是你唯一能看见自己排第几的机会。
- `finish` — 收工:调用之后不会再有下一轮,会话在这一步结束。计一步;想收工就只发这一个调用。

没有 `awk`,也没有 `sleep`:要等一会儿用 bash 内建的 `read -t 1 </dev/null`(等一秒);`awk` 能干的活多半 `sed` + `grep` 就够,不够就把中间结果写到 `/workspace` 里的文件,分几步算。

起手式:先 `cp /contract/examples/minimal.ts /workspace/script.ts` 抄一份骨架,然后用 `edit` 在它上面改那几处;或者用 `write` 一次写整份。那份骨架是契约 §6 的逐字节副本,能编译、能跑。

## 三条硬约束

1. **可写面与交付物**:`/workspace` 是唯一可写的目录,`/contract` 只读。交付物是 `/workspace` 里的 `script.ts`,单文件自包含——没有 import,也不依赖别的文件。别的文件你可以随便建,但成绩取最后一次 `evaluate` 评的那个版本的内容。
2. **单步观测上限**:每一步回给你的输出有上限,超出的部分你看不到。看不到就定向去读你想看的那一段,不要重跑一遍换个输出。
3. **步数预算**:会话最多 120 步,用完即止;快用完时每一步的回显末尾会缀一句还剩几步,看见它就先把手上这版送去评测或收工。真源是 `packages/gen/src/agent/limits.ts` 的 `AGENT_MAX_STEPS`,改那里要同步改这一句。

contract: {{contractDigest}}
