/**
 * 观测截断:三条键级上限,截断发生在**生成侧**(「每步的字节由三条键级上限管」)。
 *
 * ── 为什么这里截断,而不是在写档案时截 ──
 *
 * 线性历史每步重发,所以某一步的输出会被后续每一步重复付费。上限因此是**上下文决策**:
 * 模型看到的字节必须就是落盘的字节,否则「档案里记的是模型当时看到的」当场作废,
 * 而且省下来的上下文是假的——那段字节上一轮已经是响应 token,已经付过费了。
 *
 * ── 三条键各一个上限,不共享 ──
 *
 * | 键 | 上限 | 保留 | 理由 |
 * |---|---|---|---|
 * | `stdout` | 4 KiB | 头 30% / 尾 70% | 诊断尾部常有汇总 |
 * | `stderr` | 4 KiB | 头 70% / 尾 30% | 类型检查的第一条错误在全量诊断的开头 |
 * | `raw`(模型原文) | **不截断**(仅 64 KiB 病态保护) | — | 上一轮已是响应 token,回传不增加新信息成本 |
 *
 * 一个合计上限会让 stderr 短的步骤被允许更长的 stdout——模型无法预测自己的预算。
 *
 * ── 为什么 stdout 是 4 KiB,与 stderr 同额 ──
 *
 * 上限是**上下文决策**(见上):每一步的 stdout 会被后续每一步重发,而一段长输出对模型的
 * 全部价值通常只是「里面提到过哪几行」。16 KiB 时模型整读契约、整读观测文件都能一次成功,
 * 于是它没有理由去学「按节取」;到 4 KiB,一次 `cat` 一个长文件只剩一个头一个尾,「先定位再
 * 取段」变成唯一走得通的路——省下的是后续每一步的重复付费,不是这一轮的一次性成本。
 *
 * stderr **不跟着降**:它那一格是按「类型检查的第一条错误在开头」定的,与 stdout 的量级无关;两路
 * 同额是巧合,不是新口径。另一条更硬的理由在**别人手里**:沙箱的分段回显(哪一处失败)走 fd 3 →
 * 宿主 stderr 管道,它自己已经按 4 处节流、全绿时零字节。收 stderr 等于收掉那一层观测面——
 * 而它本来就是靠这条上限自律的。所以这里只动 stdout。
 *
 * ── 超限时给的是处方,不是一行标记 ──
 *
 * 只告诉模型「你被截了」等于白截:它下一步的动作通常就是重跑同一条命令换个输出。告警里必须
 * 有**可执行**的方向,以及被省略的字节数——那是它唯一能学会「怎么在 4 KiB 上限下工作」的地方。
 *
 * 上限定在 16 KiB 时,处方是四**条平行**的方向(`head` / `tail` / `sed -n` / `grep` / 重定向),
 * 模型从里面挑一条通常也读得完——四条平行地列着就够了。4 KiB 之下 `head -c` 一个长文件读不完
 * 任何有意义的整段,于是处方改成**两步**:先用 `grep -n` 把范围从「整个文件」收到「几行行号」,
 * 再用 `sed -n 'a,bp'` 把那一小段取出来。顺序是处方的一部分,不是排版:反过来先 `sed -n` 就得
 * 先猜行号,猜一次烧一步。所以告警里 **`grep -n` 必须排在 `sed -n` 之前**,且两处都说「行号」。
 *
 * 这段文案的存在性进 harness 身份清单(`agent/identity.ts` 的 `observation.advice` 逐条记
 * `present` / `absent`),删掉任何一条处方等于换了一个 harness。
 *
 * ── 为什么没有「给结构化行留额度」这类特例 ──
 *
 * 沙箱的分段回显(`[分段] 第 k 处失败 …`)本来就是**一条普通输出**:它落在 stderr、自己按处数
 * 节流、全绿时零字节(那一层自律在 `sandbox/argv.ts` 的分段壳里,不在这里)。一旦这条上限
 * 开始问「这一行是不是结构化的、要不要多给它几个字节」,两个后果都能预见:一是它得认得那些
 * 行的形状——于是契约又多一个家;二是「哪些字节能被我看见」开始取决于内容而不是预算,模型
 * 再也没法用「这一步还剩多少」做决策。所以这里只认字节数:超上限就截,不管是分段行还是
 * 模型自己的诊断。路过的票(分段回显、历史占位)要是不想让自己的字节被折,就把自己写短，
 * 不往这条上限上撬口。
 *
 * ── 截断按字节,不按字符 ──
 *
 * 上限的口径是字节(它同时是上下文与磁盘的账)。切点落在多字节字符中间时往回退到完整序列:
 * 交出一个半个汉字既不是原字节,也不是一个可读的输出。
 */

/** 两条有上限的观测键。`raw` 不在此列:它只有病态保护。 */
export type ObservationKey = "stdout" | "stderr";

/** 一条键的上限与保留比例(头部占 `headParts / parts`,尾部拿剩下的)。 */
export type ObservationLimit = {
  readonly limitBytes: number;
  readonly headParts: number;
  readonly parts: number;
};

/**
 * 两条键的上限。**数字的真源就是这里**:身份清单(`agent/identity.ts`)从这里取,不另抄一份。
 *
 * `headParts / parts` 是保留比例,与上限**分开**定:收紧上限改的是「一次能看多少」,不改
 * 「哪一头更该留」——stdout 的尾部常有汇总、stderr 的头部有第一条错误,这两条理由与量级无关。
 */
export const OBSERVATION_LIMITS: Readonly<Record<ObservationKey, ObservationLimit>> = {
  stdout: { limitBytes: 4 * 1024, headParts: 3, parts: 10 },
  stderr: { limitBytes: 4 * 1024, headParts: 7, parts: 10 },
};

/**
 * 告警里 `head -c` / `tail -c` 的示例字节数。
 *
 * 它必须**小于** stdout 上限(`truncate.test.ts` 有一条判据钉这件事):示例若恰好是上限本身,
 * 模型照抄的那一条命令当场被截,而它在同一条告警里刚被告知「别整读」——那是一句自相矛盾的处方。
 */
export const BANNER_BYTE_SAMPLE = 1024;

/**
 * 模型原文的病态保护上限。
 *
 * 它不是「原文的上限」: 已裁原文不截断,理由是截它的收益本来就是假的。这里只兜住
 * 病态输出(`cat` 一个巨大文件再原样贴回来),否则一条消息就能把宿主内存与档案一起打穿。
 */
export const RAW_PATHOLOGICAL_LIMIT_BYTES = 64 * 1024;

/**
 * 响应被输出上限截断、重试一枪之后仍然截断时回给模型的格式反馈。
 *
 * 与解析被拒同一个退出码:两者都是「这一步没有可执行的动作」,而不是命令失败。
 */
export const TRUNCATED_RESPONSE_FEEDBACK = [
  "你的这次回复在输出上限处被截断,所以没有动作被执行(连续两次都截断)。",
  "",
  "协议:每一步**恰好一次**工具调用,它就是这一步的全部动作——一次调用的参数就是一整段文本,",
  "所以回复越长越容易被上限切断。下一步请更简洁:只发一次调用,把命令写进它的参数里,解释压到最短。",
  "如果需要读很多东西,把读取拆到后面几步去做,不要在一次回复里贴出来。",
  "",
  "这一步已经计入步数。",
].join("\n");

/** 一个 UTF-8 序列的完整长度;首字节不合法时按 1(交给解码器做替换,不在这里猜)。 */
const sequenceLength = (lead: number): number => {
  if (lead < 0x80) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
};

/** 去掉尾部可能不完整的序列:末尾的续字节数与首字节声明的长度对不上就整段不要。 */
const trimIncompleteTail = (bytes: Buffer): Buffer => {
  let index = bytes.length - 1;
  let continuations = 0;
  while (index >= 0 && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1;
    continuations += 1;
  }
  if (index < 0) {
    return bytes;
  }
  return continuations + 1 >= sequenceLength(bytes[index]!) ? bytes : bytes.subarray(0, index);
};

/** 去掉头部可能不完整的序列:开头的续字节没有首字节,整段不要。 */
const trimIncompleteHead = (bytes: Buffer): Buffer => {
  let index = 0;
  while (index < bytes.length && (bytes[index]! & 0xc0) === 0x80) {
    index += 1;
  }
  return bytes.subarray(index);
};

/**
 * 告警块:被省略的字节数 + 可执行的方向。
 *
 * 位置放在「保留的开头」与「保留的结尾」之间,因为它描述的是中间那段被丢掉的东西;而没有
 * 任何尾段被保留时,它照样读得通(数字会说出来被丢的到底是哪一头)。
 */
const truncationBanner = (
  key: ObservationKey,
  limit: ObservationLimit,
  totalBytes: number,
  keptHead: number,
  keptTail: number,
  omitted: number,
): string =>
  [
    `[观测被截断] ${key} 共 ${String(totalBytes)} 字节,本步上限 ${String(limit.limitBytes)} 字节:` +
      `保留开头 ${String(keptHead)} 字节与结尾 ${String(keptTail)} 字节,其余 ${String(omitted)} 字节被省略。`,
    "上面的内容就是这一步能看到的全部;重跑同一条命令不会换出更多字节。",
    "下一步定向读,不要整读——分两步,顺序别反:",
    "- 第一步,先 `grep -n '<模式>' <文件>` 定位行号:把范围从「整个文件」收到「那几行」;",
    "- 第二步,再 `sed -n 'a,bp' <文件>` 取小段:`a`、`b` 是上一步拿到的起止行号,段长自己估," +
      "超了这一步的上限就再切小;",
    `- 还没有行号可依据时,\`head -c ${String(BANNER_BYTE_SAMPLE)} <文件>\` / \`tail -c ${String(BANNER_BYTE_SAMPLE)} <文件>\`` +
      "先看两头,一次只取一处;",
    "- 或者把输出重定向到 `/workspace/out.txt`,再用上面几条按需读(落盘不受本步上限约束)。",
  ].join("\n");

/**
 * 按一条上限截断文本。**纯函数**:同一输入同一上限产出同一份字节。
 *
 * 恰好等于上限时不截断(上限是「允许到这么多」,不是「必须小于」);超出一个字节就按比例
 * 保留头尾,并把两端之间的一切换成告警。
 */
export const truncateText = (
  text: string,
  key: ObservationKey,
  limit: ObservationLimit,
): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= limit.limitBytes) {
    return text;
  }
  const headBytes = Math.floor((limit.limitBytes * limit.headParts) / limit.parts);
  const tailBytes = limit.limitBytes - headBytes;
  const head = trimIncompleteTail(bytes.subarray(0, headBytes));
  const tail = trimIncompleteHead(bytes.subarray(bytes.byteLength - tailBytes));
  const omitted = bytes.byteLength - head.byteLength - tail.byteLength;
  const banner = truncationBanner(
    key,
    limit,
    bytes.byteLength,
    head.byteLength,
    tail.byteLength,
    omitted,
  );
  const parts = [head.toString("utf8"), banner, tail.toString("utf8")];
  return parts.filter((part) => part !== "").join("\n");
};

/** 按键截断一条观测。`key` 决定用哪条上限,也决定告警里点名的是哪一路输出。 */
export const truncateObservation = (key: ObservationKey, text: string): string =>
  truncateText(text, key, OBSERVATION_LIMITS[key]);

/**
 * 模型原文的病态保护:64 KiB 以内逐字节原样,超出才截。
 *
 * 与观测截断的区别要写清:它**不是**一条上限,只在病态输入上生效;生效时在末尾补一句说明,
 * 因为那一段原文已经不再等于模型写的东西,读者需要知道这一点。
 */
export const clampRaw = (text: string): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= RAW_PATHOLOGICAL_LIMIT_BYTES) {
    return text;
  }
  const head = trimIncompleteTail(bytes.subarray(0, RAW_PATHOLOGICAL_LIMIT_BYTES));
  return `${head.toString("utf8")}\n[模型原文超过 ${String(RAW_PATHOLOGICAL_LIMIT_BYTES)} 字节的病态保护上限,其余 ${String(bytes.byteLength - head.byteLength)} 字节被省略]`;
};
