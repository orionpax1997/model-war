#!/usr/bin/env python3
"""从一批对局回放里挑"值得剪"的局。

判据(都可从 replay.jsonl 现算,不读引擎):

- 规模  unit-destroyed 事件数 + 峰值单位数。战斗密度是画面感的直接来源。
- 戏剧  领先者易主次数(按点位归属数逐 tick 算领先者) + 终局领土分差归一。
        一边倒的局易主 0 次,翻盘局易主多次——这两类都好看,但剪法不同。
- 结局  victory / shortcut 优于 timeout:v0 的 timeout 是"没打完",收尾要靠字幕圆场。

输出两份榜:戏剧性(翻盘)、规模(会战),各取前若干。默认打印 markdown 表。
用法:python3 scripts/rank-matches.py <runDir> [--top N]
"""

import json
import os
import sys


def load(match_dir):
    lines = open(os.path.join(match_dir, "replay.jsonl")).read().strip().split("\n")
    meta = json.loads(lines[0])
    result = json.loads(lines[-1])
    ticks = [json.loads(line) for line in lines[1:-1]]
    # 回放首行只记 `mapHash`(字节身份),地图名在 input.json 里——两者都要,所以都读。
    with open(os.path.join(match_dir, "input.json")) as handle:
        plan = json.load(handle)
    return meta, ticks, result, plan


def analyze(match_dir):
    meta, ticks, result, plan = load(match_dir)
    counts = {"unit-destroyed": 0, "site-captured": 0, "player-eliminated": 0, "first-contact": 0}
    peak_units = 0
    peak_army = 0
    lead_changes = 0
    last_leader = None
    timeouts = 0

    for row in ticks:
        for event in row["events"]:
            kind = event.get("kind")
            if kind in counts:
                counts[kind] += 1
        units = row["units"]
        peak_units = max(peak_units, len(units))
        army = len([u for u in units if u["type"] != "worker"])
        peak_army = max(peak_army, army)
        # 领先者 = 点位最多的那一方;并列算"没有领先者",只在明确独领先时记一次易主。
        owners = [0, 0, 0, 0]
        for site in row["sites"]:
            if site["owner"] >= 0:
                owners[site["owner"]] += 1
        best = max(owners)
        leader = None if owners.count(best) > 1 or best == 0 else owners.index(best)
        if leader is not None and last_leader is not None and leader != last_leader:
            lead_changes += 1
        if leader is not None:
            last_leader = leader
        if row["events"]:
            pass

    territory = result["territoryScores"]
    top2 = sorted(territory, reverse=True)[:2]
    # 归一化分差:0 = 两名打平,1 = 赢家吃满、其余为 0。
    total = sum(territory)
    gap = 0.0 if total == 0 else (top2[0] - top2[1]) / total
    decisive = result["reason"] in ("victory", "shortcut")
    return {
        "id": os.path.basename(match_dir),
        "map": plan.get("map"),
        "seed": plan.get("seed"),
        "ticks": len(ticks),
        "reason": result["reason"],
        "rankings": result["rankings"],
        "territory": territory,
        "kills": counts["unit-destroyed"],
        "captures": counts["site-captured"],
        "eliminations": counts["player-eliminated"],
        "contact": counts["first-contact"],
        "peakUnits": peak_units,
        "peakArmy": peak_army,
        "leadChanges": lead_changes,
        "gap": round(gap, 3),
        "decisive": decisive,
        # 戏剧性:易主是主项,分差小(胶着)加分,被打崩(Elimination)加分。
        "drama": lead_changes * 10 + (1 - gap) * 6 + counts["player-eliminated"] * 4,
        # 规模:击杀与交战规模。
        "scale": counts["unit-destroyed"] * 1.0 + peak_army * 0.6,
    }


def render(rows, title, key, top):
    ranked = sorted(rows, key=lambda r: (r["decisive"], r[key]), reverse=True)[:top]
    print(f"\n## {title}\n")
    print("| # | 对局 | 地图 | 时长 | 结局 | 易主 | 击杀 | 峰值兵力 | 领土分 | 领先分差 |")
    print("| - | --- | --- | ---: | --- | ---: | ---: | ---: | --- | ---: |")
    for i, r in enumerate(ranked, 1):
        print(
            f"| {i} | `{r['id']}` | {r['map']} | {r['ticks']} | {r['reason']} | "
            f"{r['leadChanges']} | {r['kills']} | {r['peakArmy']} | {r['territory']} | {r['gap']} |"
        )
    return ranked


def main():
    run_dir = sys.argv[1]
    top = 8
    if "--top" in sys.argv:
        top = int(sys.argv[sys.argv.index("--top") + 1])
    matches_dir = os.path.join(run_dir, "matches")
    rows = [analyze(os.path.join(matches_dir, name)) for name in sorted(os.listdir(matches_dir))]
    print(f"共 {len(rows)} 局:{sum(1 for r in rows if r['decisive'])} 局打出结果,"
          f"{sum(1 for r in rows if not r['decisive'])} 局 timeout。")
    render(rows, "戏剧性榜(翻盘优先)", "drama", top)
    render(rows, "规模榜(会战优先)", "scale", top)
    print("\n## 全部对局\n")
    print("| 对局 | 地图 | 时长 | 结局 | 易主 | 击杀 | 峰值兵力 | 领土分 |")
    print("| --- | --- | ---: | --- | ---: | ---: | ---: | --- |")
    for r in sorted(rows, key=lambda r: -r["drama"]):
        print(f"| `{r['id']}` | {r['map']} | {r['ticks']} | {r['reason']} | {r['leadChanges']} | "
              f"{r['kills']} | {r['peakArmy']} | {r['territory']} |")


if __name__ == "__main__":
    main()
