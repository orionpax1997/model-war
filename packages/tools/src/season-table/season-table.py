#!/usr/bin/env python3
"""从一轮赛季的 report.json 生成完整排名表,并把花费预算回写进 report 数据。

表 = 名次/总分/均分/强度分/战力指数(=锚定期望分×1000) + 胜场/胜率/前二率/平均名次/名次分布(从逐局记录现算)
      + 生成花费(见下口径)。

花费口径(不改动原 `costMicroUsd` 渠道自报列,两列语义分开):
  1. 响应 usage 里有渠道自报的列表价金额(归一后落在归档的 `costMicroUsd`,具体键名随渠道而变,
     脚本不认键名、只认落盘列) -> 直接用,source=channel-list。
     注意这不是账单:订阅制下是目录价折算的额度名义价值,按量渠道也只是渠道自报。
  2. 没有自报价、但单价表里有该模型 -> 按 token 预算,source=budget-*:
     - 该模型逐轮缓存读记全:用实际拆分(未缓存 = 总输入 - 缓存读);
     - 缓存记录不全(部分渠道侧缓存常不回填):用有渠道自报价的模型本季 token 加权平均
       缓存命中率(参考组)套总输入,不按其残缺的实际记录算。
     金额 = 未缓存*输入价 + 缓存读*缓存读价 + 输出*输出价(价单位:美元/百万 token)。
     总量法不分长上下文档(逐轮数据才有);`-free` 命名的免费档按付费版同名模型价格预算,
     结果里带 note 标明实付 $0(单价表 schema 严格校验,注释放不进价格条目)。
  3. 两者都没有 -> source=unavailable,金额留空(不补 0、不虚构)。

输出:
  - <runDir>/ranking.csv    画图/分析直接读的平表(每行一个参赛模型)
  - <runDir>/ranking.md     人看的 markdown 表(同时打印到 stdout)
  - 回写 <runDir>/report.json:
      generationStats[].budgetCostMicroUsd  预算明细(仅来源 2/3 有值)
      standings[].generationCostMicroUsd / generationCostUsd / generationCostSource
      顶层 costBudget 元数据(方法、平均命中率口径、价格来源、注意事项)
    回写是幂等的:重跑脚本从未被改动的 costMicroUsd 重新算起。

增量加模型后再跑一轮赛季,新 report.json 不带这些字段——对着新 runDir 重跑本脚本即可。
注意:本脚本的预算基于单价表目录价,不是任何渠道的实际账单;价格与端点信息全部由调用方
通过单价表注入,脚本本身不内置任何具体渠道/模型的价格、端点或命名知识。

用法:python3 packages/tools/src/season-table/season-table.py <runDir> [--pricing <单价表.json>]
默认单价表:依次找 <runDir>/pricing.json、./pricing.json(仓库根);都没有则不做预算估算,
无自报价的模型花费列留空。
"""

import csv
import json
import os
import sys
from collections import Counter


def find_pricing(arg, run_dir):
    if arg:
        return arg
    for path in (
        os.path.join(run_dir, "pricing.json"),
        os.path.join("pricing.json"),
    ):
        if os.path.exists(path):
            return path
    return None


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    run_dir = sys.argv[1]
    pricing_arg = None
    if "--pricing" in sys.argv:
        pricing_arg = sys.argv[sys.argv.index("--pricing") + 1]

    report_path = os.path.join(run_dir, "report.json")
    with open(report_path) as handle:
        report = json.load(handle)

    pricing_path = find_pricing(pricing_arg, run_dir)
    pricing = {}
    pricing_source = None
    if pricing_path:
        with open(pricing_path) as handle:
            table = json.load(handle)
        pricing = table.get("models", {})
        pricing_source = table.get("source")

    # 胜率侧:从逐局记录现算(seats 与 rankings/perMatchScores 同序)。
    match_stats = {}
    for match in report.get("matches", []):
        for seat, rank in zip(match["seats"], match["rankings"]):
            entry = match_stats.setdefault(seat, Counter())
            entry[rank] += 1

    strength_by_player = {
        e["player"]: e for e in report.get("strength", {}).get("entries", [])
    }
    anchored_by_player = {
        e["player"]: e for e in report.get("anchoredStrength", {}).get("entries", [])
    }
    gen_by_archive = {g["archive"]: g for g in report.get("generationStats", [])}

    # 参考组平均缓存命中率(token 加权):按「有没有渠道自报价」定义参考组,不认任何具体渠道名。
    # 有自报价的渠道完整回填 usage,其缓存总计可直接加总;参考组成员只进元数据供人核对。
    ref_cache = ref_input = 0
    ref_models = []
    for gen in report.get("generationStats", []):
        hit = gen.get("cacheHitRate") or {}
        reported = (gen.get("costMicroUsd") or {}).get("value") is not None
        if reported and hit.get("cacheReadTotal") is not None and hit.get("inputTotal"):
            ref_cache += hit["cacheReadTotal"]
            ref_input += hit["inputTotal"]
            ref_models.append(gen["model"])
    ref_avg_hit = ref_cache / ref_input if ref_input else None

    rows = []
    for standing in report.get("standings", []):
        player = standing["player"]
        model = player.split("/")[1]
        gen = gen_by_archive.get(player, {})
        counts = match_stats.get(player, Counter())
        played = sum(counts.values()) or standing.get("countedMatches") or 0
        strength = strength_by_player.get(player, {})
        interval = strength.get("interval") or {}
        anchored = anchored_by_player.get(player, {})
        anchored_interval = anchored.get("interval") or {}

        input_tokens = (gen.get("input") or {}).get("value")
        output_tokens = (gen.get("output") or {}).get("value")
        self_cost = (gen.get("costMicroUsd") or {}).get("value")

        budget = None
        if self_cost is not None:
            cost_micro, source = self_cost, "channel-list"
        elif model in pricing and input_tokens is not None and output_tokens is not None:
            price = pricing[model]
            hit_info = gen.get("cacheHitRate") or {}
            full_cache = (
                hit_info.get("recordedRounds") is not None
                and hit_info.get("recordedRounds") == hit_info.get("expectedRounds")
                and hit_info.get("cacheReadTotal") is not None
            )
            if full_cache:
                cache_read = hit_info["cacheReadTotal"]
                source = "budget-actual-cache-split"
            elif ref_avg_hit is not None:
                cache_read = round(input_tokens * ref_avg_hit)
                source = "budget-reference-average-cache-hit"
            else:
                cache_read = None
                source = "unavailable"
            if cache_read is not None:
                uncached = input_tokens - cache_read
                # 单价是美元/百万 token = 微美元/token,故 token*单价 直接是微美元,不再除 1e6。
                cost_micro = round(
                    uncached * price["input"]
                    + cache_read * price.get("cacheRead", price["input"])
                    + output_tokens * price["output"]
                )
                budget = {
                    "valueMicroUsd": cost_micro,
                    "source": source,
                    "inputTokens": input_tokens,
                    "outputTokens": output_tokens,
                    "uncachedInputTokens": uncached,
                    "cacheReadTokens": cache_read,
                    "cacheHitRateUsed": hit_info.get("recordedValue") if full_cache else ref_avg_hit,
                    "pricePerMillionUsd": {
                        "input": price["input"],
                        "cacheRead": price.get("cacheRead"),
                        "output": price["output"],
                    },
                }
                if price.get("_budgetNote"):
                    budget["note"] = price["_budgetNote"]
                elif model.endswith("-free"):
                    # 单价表模式是严格校验的(不认识的字段拒跑),注释放不进条目,靠命名约定:
                    # -free 档按其付费版价格预算,实付为 0。
                    budget["note"] = "免费档按付费版同名模型价格做付费等价预算,实际支出 $0"
            else:
                cost_micro = None
        else:
            cost_micro, source = None, "unavailable"

        # 回写:预算明细进 generationStats,解析后的统一花费进 standings。
        if gen:
            gen["budgetCostMicroUsd"] = budget
        standing["generationCostMicroUsd"] = cost_micro
        standing["generationCostUsd"] = round(cost_micro / 1e6, 6) if cost_micro is not None else None
        standing["generationCostSource"] = source

        rows.append({
            "rank": standing["rank"],
            "model": model,
            "player": player,
            "totalPoints": standing["totalPoints"],
            "averagePoints": standing["averagePoints"],
            "strength": strength.get("strength"),
            "strengthLower": interval.get("lower"),
            "strengthUpper": interval.get("upper"),
            "powerIndex": round(anchored["strength"] * 1000, 2) if anchored.get("strength") is not None else None,
            "powerIndexLower": round(anchored_interval["lower"] * 1000, 2) if anchored_interval.get("lower") is not None else None,
            "powerIndexUpper": round(anchored_interval["upper"] * 1000, 2) if anchored_interval.get("upper") is not None else None,
            "anchoredMatchesPlayed": anchored.get("matchesPlayed"),
            "wins": counts.get(1, 0),
            "winRate": counts.get(1, 0) / played if played else None,
            "secondPlace": counts.get(2, 0),
            "thirdPlace": counts.get(3, 0),
            "fourthPlace": counts.get(4, 0),
            "top2Rate": (counts.get(1, 0) + counts.get(2, 0)) / played if played else None,
            "averageRank": (
                sum(rank * n for rank, n in counts.items()) / played if played else None
            ),
            "countedMatches": standing.get("countedMatches"),
            "generationCostMicroUsd": cost_micro,
            "generationCostUsd": round(cost_micro / 1e6, 6) if cost_micro is not None else None,
            "generationCostSource": source,
            "inputTokens": input_tokens,
            "outputTokens": output_tokens,
            "steps": gen.get("steps"),
            "sessionWallClockMs": gen.get("sessionWallClockMs"),
        })

    report["costBudget"] = {
        "generatedBy": "packages/tools/src/season-table/season-table.py",
        "method": (
            "有渠道自报价(costMicroUsd)直接用(source=channel-list,非账单);"
            "无自报价但单价表有该模型时按 token 预算:缓存记全用实际拆分,"
            "记不全用参考组(有自报价的模型)token 加权平均缓存命中率套总输入。"
            "原 costMicroUsd 列不改动。"
        ),
        "referenceAverageCacheHitRate": ref_avg_hit,
        "referenceCacheReadTotal": ref_cache if ref_input else None,
        "referenceInputTotal": ref_input if ref_input else None,
        "referenceModels": sorted(ref_models),
        "pricingFile": pricing_path,
        "pricingSource": pricing_source,
        "caveats": [
            "预算基于单价表目录价,不是渠道实付账单;订阅制渠道的 channel-list 是额度名义价值。",
            "总量法不分长上下文溢价档(逐轮最大输入远低于阈值时无影响)。",
            "估算只覆盖归档收敛记录,失败/探活/重试请求不在其中,与后台账单天然有差额。",
        ],
    }

    tmp_path = report_path + ".tmp"
    with open(tmp_path, "w") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(tmp_path, report_path)

    csv_path = os.path.join(run_dir, "ranking.csv")
    with open(csv_path, "w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)

    source_label = {
        "channel-list": "渠道自报",
        "budget-actual-cache-split": "预算·实际缓存拆分",
        "budget-reference-average-cache-hit": "预算·平均命中",
        "unavailable": "无数据",
    }
    md_lines = [
        f"# 完整排名 · {report.get('runId')}（规则 {report.get('ruleset')}）",
        "",
        f"共 {len(report.get('matches', []))} 局。花费 = 生成该参赛档的花费：渠道自报为响应自报标价"
        "（非账单），预算估算为 token × 单价表目录价（口径见 report.json 顶层 `costBudget`）。",
        "",
        "| 名次 | 模型 | 总分 | 均分 | 强度分 | 战力指数 | 胜率 | 胜场 | 前二率 | 平均名次 | 名次分布 1/2/3/4 | 花费 USD | 花费口径 | 输入/输出 token |",
        "|---:|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|---|---|",
    ]
    for r in rows:
        md_lines.append(
            f"| {r['rank']} | {r['model']} | {r['totalPoints']} | {r['averagePoints']:.2f} | "
            f"{r['strength']:.2f} | {format(r['powerIndex'], '.0f') if r['powerIndex'] is not None else '—'} | {r['winRate'] * 100:.1f}% | {r['wins']}/{r['countedMatches']} | "
            f"{r['top2Rate'] * 100:.1f}% | {r['averageRank']:.2f} | "
            f"{r['wins']}/{r['secondPlace']}/{r['thirdPlace']}/{r['fourthPlace']} | "
            f"{('$' + format(r['generationCostUsd'], '.4f')) if r['generationCostUsd'] is not None else '—'} | "
            f"{source_label.get(r['generationCostSource'], r['generationCostSource'])} | "
            f"{r['inputTokens']:,} / {r['outputTokens']:,} |"
        )
    md_text = "\n".join(md_lines) + "\n"
    with open(os.path.join(run_dir, "ranking.md"), "w") as handle:
        handle.write(md_text)
    print(md_text)
    print(f"已回写 {report_path};平表在 {csv_path} 与 {os.path.join(run_dir, 'ranking.md')}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
