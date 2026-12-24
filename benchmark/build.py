"""S1 榜单页生成：python3 benchmark/build.py（需要 Pillow）。数据源为 runs/2026-s1/report.json、runs/pricing-stellaisle-2026-12.json 与 packages/watch/assets，输出单个自包含页面 benchmark/s1-leaderboard.html。"""
from base64 import b64encode
from collections import Counter, defaultdict
from io import BytesIO
import json
from pathlib import Path
from random import Random

from PIL import Image, ImageDraw

root = Path(__file__).resolve().parents[1]
season = root / 'runs/2026-s1'
assets = root / 'packages/watch/assets/pixel-theme-01'
report = json.loads((season / 'report.json').read_text())
stage = json.loads((assets / 'stage.json').read_text())['families']
map_names = {'ring-road': '环形公路', 'corridor-split': '分岔走廊', 'open-clash': '开阔交锋', 'cross-cut': '十字切割'}
short = lambda ref: ref.split('/')[1]

def uri(data, mime='image/png'):
    return 'data:' + mime + ';base64,' + b64encode(data).decode('ascii')

def bitmap(path):
    return uri((assets / path).read_bytes())

def avatar(path):
    im = Image.open(assets / path).convert('RGBA')
    im = im.crop(im.getchannel('A').getbbox())
    side = round(im.height * .37)
    left = (im.width - side) // 2
    im = im.crop((left, 0, left + side, side)).resize((56, 56), Image.Resampling.NEAREST)
    f = BytesIO()
    im.save(f, format='PNG', optimize=True)
    return uri(f.getvalue())

def image_uri(image):
    f = BytesIO()
    image.save(f, format='WEBP', quality=89, method=5)
    return uri(f.getvalue(), 'image/webp')

models = []
standings = {x['player']: x for x in report['standings']}
generation = {x['archive']: x for x in report['generationStats']}
full_strength = {x['player']: x for x in report['strength']['entries']}
anchor = report['anchoredStrength']
boards = {x['player']: i for i, x in enumerate(anchor['entries'])}
finishes = [Counter() for _ in boards]
sole_wins = Counter()
by_map = [defaultdict(Counter) for _ in boards]
pairs = [[[0, 0, 0] for _ in boards] for _ in boards]
for match in report['matches']:
    ranks = match['rankings']
    ids = list(map(boards.get, match['seats']))
    for i, idx in enumerate(ids):
        rank = ranks[i]
        finishes[idx][rank] += 1
        sole_wins[idx] += rank == 1 and ranks.count(1) == 1
        by_map[idx][match['map']][rank] += 1
        for j, other in enumerate(ids):
            if i != j:
                pairs[idx][other][0 if rank < ranks[j] else 1 if rank == ranks[j] else 2] += 1

def metric(stat, key):
    return (stat.get(key) or {}).get('value')

catalog = json.loads((root / 'runs/pricing-stellaisle-2026-12.json').read_text())

def strategy_cost(stat):
    """单份策略的美元成本（微美元）：有渠道金额用渠道金额，没有就按单价表与归档用量算。"""
    actual = metric(stat, 'costMicroUsd')
    if actual is not None:
        return actual
    estimated = (stat.get('estimatedCostMicroUsd') or {}).get('value')
    if estimated is not None:
        return estimated
    slug = stat['model']
    meta = json.loads((root / stat['archive'] / 'meta.json').read_text())
    if slug == 'deepseek-v4.1-flash-1214':
        # DeepSeek 官方定价页（api-docs.deepseek.com/quick_start/pricing）：
        # 缓存命中峰 $0.006 / 谷 $0.003，未命中峰 $0.30 / 谷 $0.15，输出峰 $1.20 / 谷 $0.60；
        # 峰谷各按 50% 混合。归档 usage 为 Anthropic 语义：input_tokens 已是未缓存量。
        total = 0
        for line in meta['generationLog']:
            u = json.loads(line)['usage']
            total += round(u['input_tokens'] * 0.225 + u['cache_read_input_tokens'] * 0.0045
                           + u['cache_creation_input_tokens'] * 0.225 + u['output_tokens'] * 0.90)
        return total
    rates = catalog['models'].get(slug)
    if not rates:
        return None
    total = 0
    for line in meta['generationLog']:
        usage = json.loads(line)['usage']
        inputs, outputs = usage['prompt_tokens'], usage['completion_tokens']
        cached = usage.get('prompt_tokens_details', {}).get('cached_tokens') or 0
        tier = rates.get('longContext')
        p = tier if tier and inputs > tier['thresholdInputTokens'] else rates
        total += round((inputs - cached) * p['input'] + cached * p['cacheRead'] + outputs * p['output'])
    return total

for i, score in enumerate(anchor['entries']):
    ref = score['player']
    slug = short(ref)
    stat = generation[ref]
    models.append({
        'id': i, 'slug': slug, 'family': slug.split('-')[0].split('.')[0], 'rank': score['rank'],
        'index': round(score['strength'] * 1000), 'ci': [round(score['interval'][k] * 1000) for k in ('lower', 'upper')],
        'fitMatches': score['matchesPlayed'], 'anchor': ref in anchor['anchors'], 'seasonStrength': round(full_strength[ref]['strength'], 3),
        'games': standings[ref]['countedMatches'], 'points': standings[ref]['totalPoints'],
        'finish': [finishes[i][j] for j in range(1, 5)], 'solo': sole_wins[i],
        'maps': {k: [by_map[i][k][1], sum(by_map[i][k].values())] for k in map_names},
        'cost': strategy_cost(stat), 'input': metric(stat, 'input'), 'output': metric(stat, 'output'),
        'wall': stat.get('sessionWallClockMs'), 'steps': stat.get('steps'),
    })

# Render a base layer from the actual map dimensions/terrain, using the game's scene kit.
rng = Random(21)
size = 640
sprites = {}
for kind, width in [('wall', 32), ('bush', 22), ('rock', 19), ('bloom', 13), ('base', 44), ('outpost', 26), ('resource', 19)]:
    im = Image.open(assets / f'kits/{kind}.png').convert('RGBA')
    sprites[kind] = im.resize((width, round(im.height * width / im.width)), Image.Resampling.NEAREST)

def board_art(terrain, sites):
    img = Image.new('RGBA', (size, size))
    draw = ImageDraw.Draw(img)
    wall = []
    for y, row in enumerate(terrain):
        for x, tile in enumerate(row):
            v = rng.randrange(0, 15)
            if tile == '#':
                c = (74 + v, 87 + v, 65 + v)
                if (y + x) % 2 == 0:
                    wall.append((x, y))
            else:
                c = (108 + v, 146 + v, 80 + v)
            draw.rectangle((x * 10, y * 10, x * 10 + 9, y * 10 + 9), fill=c)
            for _ in range(3):
                px, py = x * 10 + rng.randrange(9), y * 10 + rng.randrange(9)
                dv = rng.choice((-12, -6, 8, 15))
                draw.rectangle((px, py, px + 1, py + 1), fill=tuple(p + dv for p in c))
    placements = [(y, x, 'wall') for x, y in wall]
    for y, row in enumerate(terrain):
        for x, tile in enumerate(row):
            if tile == '.' and rng.random() < .04 and all(abs(x-s['x']) + abs(y-s['y']) > 2 for s in sites):
                placements.append((y, x, rng.choice(['bush', 'rock', 'bloom'])))
    placements += [(s['y'], s['x'], s['kind']) for s in sites]
    for y, x, kind in sorted(placements):
        spr = sprites[kind]
        img.alpha_composite(spr, (x * 10 + 5 - spr.width // 2, y * 10 + 10 - (spr.height * 2 // 3)))
    return img.convert('RGB')

featured = []
for slug, label in map_names.items():
    match, = [v for v in report['matches'] if v['map'] == slug and set(v['seats']) == set(list(boards)[:4])]
    mp = json.loads((root / 'maps' / f'{slug}.json').read_text())
    with (season / 'matches' / match['matchId'] / 'replay.jsonl').open() as f:
        ticks = [o for line in f if (o := json.loads(line))['type'] == 'tick']
    frames = []
    for t in ticks[::5] + ([ticks[-1]] if ticks[-1]['tick'] % 5 else []):
        frames.append([t['tick'],
            [[u['owner'], u['x'], u['y'], ['worker', 'melee', 'ranged', 'cavalry'].index(u['type'])] for u in t['units']],
            [[s['x'], s['y'], s['owner'], ['base', 'outpost', 'resource'].index(s['kind'])] for s in t['sites'] if s['owner'] is not None]])
    f = {
        'id': match['matchId'], 'slug': slug, 'name': label, 'seats': list(map(boards.get, match['seats'])),
        'rankings': match['rankings'], 'reason': match['reason'], 'seed': match['seed'],
        'map': image_uri(board_art(mp['terrain'], ticks[0]['sites'])), 'frames': frames,
        'contact': next((t['tick'] for t in ticks for e in t['events'] if e['kind'] == 'first-contact'), None),
        'captures': sum(e['kind'] == 'site-captured' for t in ticks for e in t['events']),
    }
    featured.append(f)

champion = models[0]
data = {
    'date': report['runId'][:10], 'matches': len(report['matches']), 'anchors': len(anchor['anchors']),
    'points': report['rankPoints'], 'samples': anchor['bootstrapSamples'], 'maps': map_names, 'models': models,
    'pairs': pairs, 'featured': featured,
    'portraits': {k: bitmap(stage[k]['file']) for k in sorted({m['family'] for m in models})},
    'avatars': {k: avatar(stage[k]['file']) for k in sorted({m['family'] for m in models})},
    'champion': bitmap(stage[champion['family']]['poses']['victory']['large']),
    'backdrop': bitmap('kits/result-backdrop.png'),
}
page = Path(__file__).with_name('template.html').read_text().replace('/*__S1_DATA__*/', json.dumps(data, ensure_ascii=False, separators=(',', ':')).replace('</', '<\\/'))
output = Path(__file__).with_name('s1-leaderboard.html')
output.write_text(page)
print(f'{output} ({output.stat().st_size / 1024:.0f} KiB)')
