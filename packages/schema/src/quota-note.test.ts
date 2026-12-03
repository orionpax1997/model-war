/**
 * 额度临期那句话的分档:什么时候说、说哪一句。
 *
 * ── 为什么它是一条纯函数判据,而不是两处各写一遍 ──
 *
 * 这句话有两个**进程**在印:gen 的宿主服务(拒绝档)与 `apps/cli` 的探针成功档(那一段文案跑在
 * 子进程里)。两边各写一份「还剩一次」的判断会漂,而漂的形状最难发现——被拒那一档说「最后一次
 * 机会」、成功那一档不说,于是模型只在它已经决定不调的那一刻才看见临期提示。
 *
 * 只钉**外部可观察**的两端:宽裕时不缀(这句话每步都要占一行上下文),只剩最后一次时改口成
 * 祈使并说清后果。措辞本身不在判据里——它给人读,改词不该让门禁变红。
 */

import { expect, it } from "vitest";

import { quotaLastChanceNote } from "./quota-note.js";

it("还宽裕时不缀;只剩最后一次与这一发是最后一次各有一句,都直说「最后一次机会」", () => {
  // `call` 是**这一次**的序号(dispatcher 在调用服务之前就 +1),所以剩余 = 上限 − call。
  // 还剩两次及以上:一个字都不缀(这句话每一步都要占一行上下文)。
  expect(quotaLastChanceNote(1, 3)).toBe("");
  expect(quotaLastChanceNote(1, 5)).toBe("");
  expect(quotaLastChanceNote(2, 5)).toBe("");
  // 只剩最后一次:说出**不用会怎样**(作废),而不是只说「还剩 1 次」。
  const oneLeft = quotaLastChanceNote(2, 3);
  expect(oneLeft).toContain("最后一次机会");
  expect(oneLeft).toContain("作废");
  expect(quotaLastChanceNote(4, 5)).toBe(oneLeft);
  // 这一发就是最后一次:换一句「用完就作废」,而且说清再调会被拒。
  const final = quotaLastChanceNote(3, 3);
  expect(final).toContain("最后一次机会");
  expect(final).toContain("再调会被直接拒");
  expect(quotaLastChanceNote(5, 5)).toBe(final);
  // 超限(不该被印,但读数本身不许说假话):仍落「最后一次」那一档,不回空串。
  expect(quotaLastChanceNote(4, 3)).toBe(final);
});
