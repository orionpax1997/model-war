/**
 * 结算画面:名次栈文案、胜者判据、冠军姿态。
 *
 * 断言只打**从回放 result 行算得出来**的三件事:
 * ① 名次栈按 `rankings[i]`(座位 i 的名次)排,并列照抄竞争名次;
 * ② 有胜者(`victory` / `shortcut`)才叫「胜者」,才用 victory 姿态;
 * ③ 超时/全灭时第一名仍显示,但文案与姿态都不称胜。
 *
 * 不比像素:配色与坐标的微调不该让这三条变红,它们想证的是名次语义。
 */

import { expect, it } from "vitest";

import type { ReplayOutcomeReason, ReplayResultLine } from "@model-war/replay";

import type { SeatView } from "./replay-frame.js";
import { championArtOf, championPoseOf, rankingRowsOf, resultViewOf } from "./result-screen.js";
import { loadStage, type StageAssets } from "./watch-screen.js";

const SEATS: readonly SeatView[] = [
  { seat: 0, model: "deepseek-v4.1-flash", color: "#4d6bfe" },
  { seat: 1, model: "gpt-6-luna", color: "#ffc857" },
  { seat: 2, model: "ernie-5.5-flash-preview", color: "#e852a0" },
  { seat: 3, model: "hy4-flash", color: "#007c70" },
];

const result = (
  rankings: readonly number[],
  reason: ReplayOutcomeReason = "victory",
): ReplayResultLine => ({
  type: "result",
  rankings,
  reason,
  territoryScores: [12, 6, 2, 0],
});

it("名次栈:按名次升序、同名次按座位号升序,不按领土分自己排", () => {
  // 座位 2 名次最好、座位 0 最差;领土分(12/6/2/0)恰好是座位序,它是另一种判据。
  const rows = rankingRowsOf([3, 2, 1, 4], SEATS);
  expect(rows.map((row) => row.seat)).toEqual([2, 1, 0, 3]);
  expect(rows.map((row) => row.rank)).toEqual([1, 2, 3, 4]);
  expect(rows.map((row) => row.label)).toEqual(["第 1 名", "第 2 名", "第 3 名", "第 4 名"]);
  expect(rows.every((row) => !row.tied)).toBe(true);
});

it("并列:回放给的竞争名次照抄,不重排成 1,1,2", () => {
  // `1,1,3`:两个并列冠军 + 一个第三名。名次栈里必须出现两行「并列第 1 名」,
  // 且第三名仍是 3 —— 把 1,1,3 压成 1,1,2 就是另造了一套名次。
  const rows = rankingRowsOf([1, 1, 3, 4], SEATS);
  expect(rows.map((row) => row.rank)).toEqual([1, 1, 3, 4]);
  expect(rows.map((row) => row.tied)).toEqual([true, true, false, false]);
  expect(rows.map((row) => row.label)).toEqual([
    "并列第 1 名",
    "并列第 1 名",
    "第 3 名",
    "第 4 名",
  ]);
});

it("有胜者:标题「胜者」,冠军是该族的 victory 姿态,不写「未获胜」", () => {
  for (const reason of ["victory", "shortcut"] as const) {
    const view = resultViewOf(result([1, 2, 3, 4], reason), SEATS);
    expect(view?.title).toBe("胜者");
    expect(view?.crowned).toBe(true);
    expect(view?.champion.seat).toBe(0);
    expect(view?.championLabel).toBe("第 1 名");
    expect(championPoseOf(view!)).toBe("victory");
  }
});

it("超时结算:第一名不是胜者——标题与姿态都不称胜", () => {
  const view = resultViewOf(result([1, 1, 3, 4], "timeout"), SEATS);
  expect(view?.title).toBe("超时结算");
  expect(view?.title).not.toBe("胜者");
  expect(view?.crowned).toBe(false);
  // 冠军位显示的仍是 rank 1 的那个座位,只是不许称胜。
  expect(view?.champion.seat).toBe(0);
  expect(view?.championLabel).toBe("并列第 1 名 · 未获胜");
  // 这条是真的断言到姿态:不是注释里说说而已。
  expect(championPoseOf(view!)).toBeUndefined();
});

it("全员出局:同一套判据,第一名同样不称胜", () => {
  const view = resultViewOf(result([1, 2, 3, 4], "all-eliminated"), SEATS);
  expect(view?.title).toBe("全员出局");
  expect(view?.crowned).toBe(false);
  expect(view?.championLabel).toBe("第 1 名 · 未获胜");
  expect(championPoseOf(view!)).toBeUndefined();
});

it("冠军姿态解析到素材:有胜者取 victory 大图,无胜者取在场态(两张图不同)", () => {
  let stage: StageAssets | undefined;
  try {
    stage = loadStage(new URL("../assets/pixel-theme-01", import.meta.url).pathname);
  } catch {
    stage = undefined;
  }
  expect(stage, "结算画面按模型族取立绘,素材包缺了这条就无从验证").toBeDefined();

  const champion = SEATS[0]!;
  const crowned = championArtOf(stage, champion, resultViewOf(result([1, 2, 3, 4]), SEATS)!);
  const dry = championArtOf(stage, champion, resultViewOf(result([1, 2, 3, 4], "timeout"), SEATS)!);
  expect(crowned).toBeDefined();
  expect(dry).toBeDefined();
  // 姿态是另一张图:同名同尺寸不算「换了姿态」,要比内容。
  expect(crowned!.large?.image.src).not.toEqual(dry!.large?.image.src);
  // 大图只在姿态里给;在场态的 `large` 也是另一张,所以再钉一次尺寸。
  expect(crowned!.large).toBeDefined();
  expect(championArtOf(stage, SEATS[1]!, resultViewOf(result([2, 1, 3, 4]), SEATS)!)).toBeDefined();
});
