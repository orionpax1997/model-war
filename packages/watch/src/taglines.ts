/**
 * 开屏名字牌上的模型标签语:每个参赛模型一句话,编辑内容,住在 watch(展示层)。
 *
 * ── 为什么不在 report.json 里 ──
 *
 * 标签语是解说的梗,不是赛季数据:report 由 runner 生成、形状是契约,往里塞展示文案会让
 * 「改一句梗」变成改报告形状。它也不进 `season.yaml`/`models.yaml`(本地忽略配置,
 * 入库的真源不该是本地文件)。放 watch 是因为只有开屏消费它,且观众身份按 slug 认人——
 * 与 `record.ts` 的 `recordKeyOf` 同一把键:`archive/<slug>/<runId>` 的第二段
 * (含 `-free` 后缀段,如 `muse-ember-1.1-free`)。
 *
 * 没有登记的 slug 就没有标签语那一行(不猜、不拒跑):新模型进赛季时补一行即可,
 * 补之前开屏照常显示其余小字。
 */

/** slug → 一句话标签语(S1 赛季拟定;改梗只改这里)。 */
export const MODEL_TAGLINES: Readonly<Record<string, string>> = {
  "gpt-6.2-sol": "你会说龙语吗？",
  "claude-fable-5-2": "寓言 No, 鬼故事 Yes",
  "gpt-6.2-astra": "ДστгдΞπλΩЖФΣΔ",
  "gpt-6.3-astra": "什么叫性价比极高的最强模型？",
  "claude-opus-5-5": "智慧的小曲~",
  "gemini-4-neon": "次元漫游者",
  hy4: "万年老二专业户",
  "kimi-k3.1-pro": "时光机的力量",
  "muse-ember-1.1-free": "新性价比之王",
  "glm-5.4": "前国模一哥",
  "claude-haiku-5-5": "小克当家",
  "qwen4-max": "开源小模型的神，But 大模型",
  "deepseek-v4.1-flash": "性价比之王",
  "deepseek-v4.1-flash-1214": "后训练仙人",
  "minimax-m4": "默默参赛",
  "mimo-v2.6-pro": "气氛担当",
  "hy4-flash": "重在参与",
};
