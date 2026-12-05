/**
 * 子命令参数解析那一格（`--root` / `--model` / `--observations` / `--expected-plan` 四个
 * 带值的 flag，与 `--plan` 这个不带值的开关）。
 *
 * 断言对象只有**解析结果**：值被摘到哪、位置参数剩下什么。这格是纯函数，起 VM 起子进程
 * 都不合适，真实调用点（`match` / `verify` / 试跑入口）的行为由各自的 e2e 覆盖。
 */

import { expect, it } from "vitest";

import { splitArgs } from "./args.js";

it("--root：值被摘走，不混进位置参数（顺序无关）", () => {
  expect(splitArgs(["match", "--root", "/install", "input.json"])).toEqual({
    root: "/install",
    observationsPath: undefined,
    expectedPlanPath: undefined,
    planMode: false,
    positional: ["match", "input.json"],
  });
  // 顺序不该决定命令能不能跑：根写在后面同样摘得出来。
  expect(splitArgs(["input.json", "--root", "/install"])).toEqual({
    root: "/install",
    observationsPath: undefined,
    expectedPlanPath: undefined,
    planMode: false,
    positional: ["input.json"],
  });
});

it("--observations：值被摘走，不混进位置参数", () => {
  expect(
    splitArgs([
      "candidate.js",
      "--root",
      "/install",
      "--observations",
      "/install/archive/alpha/observed-r1.jsonl",
    ]),
  ).toEqual({
    root: "/install",
    observationsPath: "/install/archive/alpha/observed-r1.jsonl",
    expectedPlanPath: undefined,
    planMode: false,
    positional: ["candidate.js"],
  });
});

it("--model：试跑入口的模型 slug，值被摘走，不混进位置参数", () => {
  expect(splitArgs(["--plan", "--root", "/install", "--model", "gpt-6.1-sol"])).toEqual({
    root: "/install",
    model: "gpt-6.1-sol",
    observationsPath: undefined,
    expectedPlanPath: undefined,
    planMode: true,
    positional: [],
  });
  // 缺值同义于不给：下一条 flag 不会被吃成模型名。
  expect(splitArgs(["--model", "--root", "/install"]).model).toBeUndefined();
});

it("两个 flag 都在时各归各家，互不串味", () => {
  const split = splitArgs(["--observations", "/obs.jsonl", "--root", "/install", "a.js"]);
  expect(split.observationsPath).toBe("/obs.jsonl");
  expect(split.root).toBe("/install");
  expect(split.positional).toEqual(["a.js"]);
});

it("缺值 = 该 flag 不给（与不写同义），不把下一条吃成它的值", () => {
  expect(splitArgs(["candidate.js", "--observations"])).toEqual({
    root: undefined,
    observationsPath: undefined,
    expectedPlanPath: undefined,
    planMode: false,
    positional: ["candidate.js"],
  });
});

it("值长得像 flag（下一条以 `-` 开头）→ 按缺值处理，不吃掉它", () => {
  // 少了这条规则，`--observations --root /x` 会把 `--root` 当成观测路径吃掉，
  // 真正的根反而落进位置参数（目录被当成 input.json 去 JSON.parse）。
  expect(splitArgs(["--observations", "--root", "/install", "input.json"])).toEqual({
    root: "/install",
    observationsPath: undefined,
    expectedPlanPath: undefined,
    planMode: false,
    positional: ["input.json"],
  });
});

it("别的子命令不收的 flag 只是被摘走、不生效（解析归本格，生效归各子命令）", () => {
  // `match` 不读 `observationsPath`，但它也不会因此把这条当成位置参数。
  const split = splitArgs(["--observations", "/obs.jsonl", "input.json"]);
  expect(split.observationsPath).toBe("/obs.jsonl");
  expect(split.positional).toEqual(["input.json"]);
});

it("不带值的 flag 不进位置参数（既有行为：`-x` 这类不是位置参数）", () => {
  expect(splitArgs(["-x", "candidate.js"])).toEqual({
    root: undefined,
    observationsPath: undefined,
    expectedPlanPath: undefined,
    planMode: false,
    positional: ["candidate.js"],
  });
});

it("--plan 是不带值的开关：摘成 planMode，不吃掉后面的位置参数", () => {
  const split = splitArgs(["--plan", "--root", "/install"]);
  expect(split).toEqual({
    root: "/install",
    observationsPath: undefined,
    expectedPlanPath: undefined,
    planMode: true,
    positional: [],
  });
  // 试跑入口的另一种排版（开关在前、候选在后）同样摘得干净。
  expect(splitArgs(["candidate.js", "--plan"]).planMode).toBe(true);
  expect(splitArgs(["candidate.js", "--plan"]).positional).toEqual(["candidate.js"]);
});

it("--expected-plan：值被摘走，与 --observations 各归各家", () => {
  const split = splitArgs([
    "candidate.js",
    "--expected-plan",
    "/tmp/plan.json",
    "--observations",
    "/tmp/obs.jsonl",
  ]);
  expect(split.expectedPlanPath).toBe("/tmp/plan.json");
  expect(split.observationsPath).toBe("/tmp/obs.jsonl");
  expect(split.planMode).toBe(false);
  expect(split.positional).toEqual(["candidate.js"]);
  // 缺值同样按不给处理，`--observations` 不会被当成它的值。
  expect(splitArgs(["--expected-plan", "--observations", "/tmp/obs.jsonl"]).expectedPlanPath).toBe(
    undefined,
  );
});

it("--probe-call / --probe-limit：探针的「第几次」与上限，值被摘走", () => {
  // 计数器在 gen 的 dispatcher（会话级状态），入口是一次子进程、看不到本会话的历史，
  // 所以这两个数由 gen 一路带下来；本格只负责摘。
  const split = splitArgs([
    "candidate.js",
    "--root",
    "/install",
    "--match-limit",
    "8",
    "--probe-call",
    "2",
    "--probe-limit",
    "5",
  ]);
  expect(split.probeCall).toBe("2");
  expect(split.probeLimit).toBe("5");
  expect(split.matchLimit).toBe("8");
  expect(split.positional).toEqual(["candidate.js"]);
  // 缺值同义于不给。
  expect(splitArgs(["candidate.js", "--probe-call"]).probeCall).toBeUndefined();
  expect(splitArgs(["candidate.js", "--probe-limit", "--root", "/x"]).probeLimit).toBeUndefined();
});

it("--match-limit：探针模式的场数，值被摘走、不被吃掉也不吃掉下一条 flag", () => {
  const split = splitArgs([
    "candidate.js",
    "--root",
    "/install",
    "--model",
    "alpha",
    "--match-limit",
    "8",
  ]);
  expect(split.matchLimit).toBe("8");
  // 值原样是字符串：是不是正整数由入口判（它才是知道自己要不要这个数的那一侧）。
  expect(split.positional).toEqual(["candidate.js"]);
  // 缺值同义于不给（探针模式的判据是「给了这个 flag」，不给就是整张网格那条路）。
  expect(splitArgs(["candidate.js", "--match-limit"]).matchLimit).toBeUndefined();
  expect(splitArgs(["candidate.js", "--match-limit", "--root", "/x"]).matchLimit).toBeUndefined();
});
