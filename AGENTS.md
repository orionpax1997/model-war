# Agent Skills

This repository uses Matt Pocock's engineering skills (installed under `.agents/skills/`).

## Git

- **提交信息里禁止出现 `Co-Authored-By`（以及任何 `co-authored-by`）。** 本仓库只有一个作者；带上它会让 GitHub 把那个邮箱算成 contributor。历史上 agent 手写过 `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`（那几次跑的模型并不是 Claude,是照抄的串）,已在 2026-10 用 filter-repo 剥掉。`.githooks/commit-msg` 负责拦住，新 clone 需要 `pnpm run setup:hooks` 装上（装包时 `prepare` 也会自动装）。

## Agent skills

### Subagents

- code-review skill:Standards 与 Spec 两个子代理都用 `Review`(`.pi/agents/review.md`)派发。
- research 任务：调研与探索一律派给 `Explore` 子代理，主线程只下指令和聚合结论，不自己读文件爬代码。派发时必须在 prompt 里写明「用 codegraph 查」,探索子代理优先调用 codegraph MCP 工具（见下节）,grep/find/read 只作补充。
- 探索子代理的产出是结论 + 关键文件：行号引用，不是文件转储；不要让它整段贴源码回来。
- **本地检查时机**：实现期间按需跑 `pnpm run quick`（只做静态检查，不跑测试）。功能接通、准备验收时跑 `pnpm run check`；有行为变更时，交付前跑 `pnpm run check -- --full`。只改说明文档，以 `pnpm run check` 收口。CI 和合并门禁不变。
- **让 `check` 选测**：按改动计算并打印选测依据，不手挑测试族。
- 「跑什么」不写在这里：链的家是 `package.json` 与 `packages/tools/src/scope/`（`check.ts` 的 `FULL_CHAIN`、`change-radius.ts` 的 `RADIUS`）。要改分层去改代码，不要在文档里加第二份判据。
- `verify:wide`、`test:gates`、`test:slow`、`gate:selfproof`、变异测试等专项检查只在验收明确要求或改动直接影响其覆盖范围时运行，并说明原因。

### 门禁纪律

- **agent 不得运行 `pnpm run mutate:baseline`。** 变异基线的抬升只由这条命令完成，它不在任何流水线、默认链或常跑入口上。agent 的职责是修测试把分数拉回去，不是抬基线让门禁变绿。
- 这条与「`gate:selfproof --probe` 只准用于反例」是同一个形状：**能改判据的开关，不能出现在判据自己的正常路径上**。门禁自测里它也只能指向临时路径，不许碰 `stryker/baseline/`。

### 工作记录与长期信息

长期项目事实进入代码、配置、方向性设计文档或 ADR，并由对应位置作为唯一真源。分支、worktree 与临时任务记录服务于当前工作，完成后清理，不承担长期文档职责。

**因此代码注释、提交正文与入库文档里一律不写指向 `.scratch/` 的指针**——那里不被跟踪，合进 `main` 之后就是死链，而「理由在那头」是最坏的一种：读者只看到路径，结论已经随目录清掉。判据是「删掉 `.scratch/` 之后这句话还成不成立」。细则见 `docs/agents/issue-tracker.md`。

### 工作分支

`.agents/skills/implement-spec/SKILL.md` 保持原样；以下三节覆盖该技能中分支、提交、合并、清理四步。

| 分支             | 切自           | 生命期                                               |
| ---------------- | -------------- | ---------------------------------------------------- |
| `main`           | —              | 恒绿；只接 hotfix 与收尾提交                         |
| `feature/<slug>` | `main`         | 一个变更流；可作为 draft PR 基点；合回即删           |
| `wt/<slug>-<NN>` | 当前变更流分支 | 一个本地工作区；合回即删                             |
| `exp/<slug>`     | `main`         | 长期对照实验（换规则版本、换运行时），不混进交付分支 |

hotfix 落到 `main` 后，立刻把各活跃变更流分支 rebase 一遍。

### 提交：格式与正文

首行 `type(scope): 中文描述`；`type` 取 `feat fix docs refactor test perf build ci chore`；`scope` 取包目录名（`engine`、`runner`、`gen`、`cli`、`schema`、`replay`、`tools`）或子系统名（`dag`、`season`、`budget`、`sandbox`、`rules`、`git`），跨包用逗号并列。首行与正文之间空一行，正文用自然段或 `- ` 分点；需要指针时用 `Refs:` footer，指向长期存在的 `docs/adr/` 与 `docs/*`。

正文要让人读完就知道这次做了什么、波及到哪里、为什么这么做；这些在 diff 里读不全，得由写的人补上。怎么组织自己定，不设固定栏目。

### 提交：粒度

粒度按概念计，不按 ticket 计：条数等于概念数，与票数无关。**这条在合并点也要验一遍**，不只在写提交时：接手一条变更流的第一件事是把提交清单摊开、按概念分组，提交数与概念数不等就先停下问。过细与过粗同罪：整条流压成一条是绕开判据，同一机制拆成四条是没做这件判断。小 spec 且单一概念，留一个提交；同一机制被拆成两半的票，合成一个，避免「绿但半成品」的中间提交；机械改动（生成物重跑、格式化、批量改名）单独成提交，不混进逻辑改动。检验「一个概念」的办法是单独 revert 它：动作有意义，且 revert 后仍绿。想拆提交而拆不动，是 spec 混了多个概念——先拆 spec。

两条判据在合并点会打架，裁决是：**「提交数 = 概念数」优先，「机械改动单独成提交」让位**。机械改动单独立着的意义是「不混进逻辑 diff」；合并点要的是「一条提交一条概念」，而一条生成物重录没有独立的概念生命（revert 它等于把生成物退回旧版，不回答任何「去掉这个约束会怎样」）。所以机械改动跟着它**服务的那条概念**走，在正文里点名它重录了什么。仍满足「不混进」：它有自己的段落，不在逻辑 diff 里夹带。

### 合并与清理

- 合并派给 `Merge` 子代理(`.pi/agents/merge.md`),它带着分组清单在身:第 0 步摊开提交、按概念分组、**按组重排成一组一条**,把重排后的清单写进合并提交正文。别用一个「合并 + 跑验收 + 推送」的临时 prompt 派活——粒度那一步会随之消失。派不出去就自己在主线程走完这四步,不许跳过第 0 步。
- 合回 `main` 用 rebase 或 `--no-ff`。**两个方向同一句判据：提交数 = 概念数**。少于它（本地用 `reset --soft` 压成一条、手工 `commit` 一条收口、GitHub 的 squash 按钮）与多于它（带着 50 个提交直接合，或只拿到 22 个就合）同罪，都是绕开粒度判据。重排是 `Merge` 的活：按组 `cherry-pick -n` 重放，每组一条、正文合并、重排前后 `git diff` 为空、每组在自己树上验过。
- 合并点是验收点：`verify` 在待合入的树上绿；值得独立验收的票，其断言已随提交留在代码里。
- 合入一个工作分支后跑其范围的测试，随即删除其 worktree 与分支，不等全部完成统一清理。
- 冲突超过三个文件或属非机械冲突，退回实现者重做；merger 只搬运，不改代码。

以上是提示词层约束，不配脚本、不加 gate：反馈循环的速度优先于机器强制。

「概念」判不出来,所以它不以 gate 的形式存在,而以**角色定义**的形式存在:判据写不出可计算的形状时,让它跟着干活的那个 agent 走(`.pi/agents/merge.md`),而不是指望派活的人临时想起来。

## Design docs

阅读顺序：docs/vision.md(why)→ docs/gdd.md(玩法意图与约束)→ docs/hld.md(how)。精确规则与参数不在设计文档里，读 `docs/rules-v3/`(面向模型的契约)与 `rulesets/*.json`。

每个事实只有一个家。写或改文档时，先看它归谁：

| 文档           | 唯一拥有                                                             | 不写（留指针）                         |
| -------------- | -------------------------------------------------------------------- | -------------------------------------- |
| GLOSSARY.md    | 领域词汇与容易误用的概念                                             | 规则、架构、决策                       |
| docs/vision.md | 定位、服务对象、核心差异、非目标与产品取舍、长期风险                 | 规则机制、工程方案、验收条款           |
| docs/gdd.md    | 玩法设计意图、不可从代码推导的约束、规则侧决策记录                   | 精确规则与结算顺序、参数取值、工程实现 |
| docs/hld.md    | 架构与包拓扑、进程模型、确定性手段、沙箱威胁模型、不可破坏的工程约束 | 玩法规则、参数取值、需求条目           |
| docs/adr/      | 决策记录：问题 / 方案 / 被否方案 / 长期约束 / 重评条件               | 当前实现、当前取值（会过期）           |
| docs/rules-v3/ | 面向模型的契约（生成物）                                             | 私有实现细节                           |

- 参数取值真源是 `rulesets/*.json`;`docs/rules-vN` 的数值表由它生成，文档里不复制取值。
- **代码是真源，但契约不可删**：`docs/rules-vN/` 是模型唯一能读到的规则输入（相当于公开 API 文档），由代码、schema 与 `rulesets/` 生成，由漂移门禁保证不漂移。
- **验收不由需求编号承担**：验收条款写在能被跑出来的东西上（命令、测试、门禁）；`docs/hld.md` §11 是那张落点表。
- 文档之间冲突时：先看真源（代码 / `rulesets/` / 生成物），再看 ADR 与代码头注的裁决；发现冲突就修矛盾的一方（删除或改指针），不要两边各留一份。
- 变更历史由 git 承载，文档头部不写逐版本变更记录。

## Domain docs

When exploring a domain area, read the relevant `GLOSSARY.md` and ADRs first. See [docs/agents/domain.md](docs/agents/domain.md) for the lookup rules.

<!-- CODEGRAPH_START -->

## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tool (when available):** `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.
- **Shell (always works):** `codegraph explore "<symbol names or question>"` prints the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->
