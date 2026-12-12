#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
cover_titles.py —— 封面候选标题（2026-11-09）

背景：审核页要让用户「从 3 个候选里挑一个，或者自己写」。候选不可能是凭空来的，
也没有 LLM 在打包那条链路上，所以兜底用可解释的规则从现成文字里提炼：
  素材 = 飞书选题标题 + 前几条字幕（口播原话）+ 封面.json 里已有的 title
  规则 = 切短句 → 去第三人称（她/他→我）→ 按「第一人称 / 有钩子词 / 够短」打分 → 组 3 条

优先级（2026-11-09 用户定，写稿定稿的候选优先于现场生成）：
  1. **feishu**：飞书表「候选标题」列（写稿时定的 3 条，随文案一起入库）→ 有就直接用，
     不再基于文案生成；列为空 / 本条是 ASR-only 时才走下面两级。
  2. **agent**：`2_分析/封面.json` 的 `candidates`（Agent 读得懂语义，比规则强）。
  3. **script**：本脚本按文案/字幕现场规则提炼（纯兜底，保证页面不空）。

飞书候选是「发布标题候选」，可能长于封面的 ≤14 字口径 —— 保留原样不硬截，
由用户在审核页挑或精简（页面会按 ≤14 字提示），截断反而会把她定好的标题改坏。

优先级（谁更可能被点开，仅第 3 级规则提炼用）：
  1. 她自己说出口的话（口播原话第一人称，最像本人）
  2. 含结论/对比词（才懂、只有、别、不要、不是…是、就赢）——钩子
  3. 含数字
  4. 长度 6~14 字（太短没信息，太长封面放不下）

用法：
  python3 cover_titles.py <剪口播工作区> [--json | --json-detail]
  from cover_titles import build_candidates
  build_candidates(ws) -> ["...", "...", "..."]
  build_candidates(ws, with_source=True) -> (["...", ...], "feishu|agent|script")
  --json-detail 输出 {"candidates":[...], "source":"...", "count":3}，供打包脚本标注来源
"""
from __future__ import annotations

import json
import os
import re
import sys

MAX_LEN = 14
HOOK_WORDS = ("才懂", "才明白", "才看清", "只有", "别", "不要", "不是", "就够", "赢了",
              "短", "一样", "最后", "其实", "原来", "再也不", "千万别")
PUNCT = re.compile(r"[，。！？；：、,.!?;:\n\r\t（）()「」“”\"'—…]+")

# 飞书「候选标题」列的容错解析（2026-11-09）：
# 约定入库格式是「3 行纯标题，第一行=主推」，但也兼容直接从草稿粘过来的
# 「1. 《xxx》（首推）—— 说明」和 JSON 数组 / 分号分隔，避免历史记录读不出来。
_CAND_EXPLAIN = re.compile(r"——|—|--|\s+-\s+")
_CAND_NUMBER = re.compile(r"^\s*(?:\d+\s*[.、)）]\s*|[①②③④⑤⑥]\s*|[（(]\s*\d+\s*[)）]\s*)")
_CAND_TAG = re.compile(r"[（(]\s*(?:首推|主推|首选|推荐|建议|备选|主标题)\s*[)）]")
_CAND_BOOK = re.compile(r"《([^》]+)》")


def parse_candidate_titles(raw, limit=3):
    """飞书「候选标题」列原文 → 纯标题列表（最多 limit 条，保序，第一条=主推）。

    不去重语义、不套 ≤14 字过滤：那是写稿时定好的标题，硬截/硬改会改坏。
    """
    items = []
    if isinstance(raw, (list, tuple)):
        items = [str(x) for x in raw]
    elif isinstance(raw, str):
        s = raw.strip()
        if not s:
            return []
        if s.startswith("["):
            try:
                j = json.loads(s)
                if isinstance(j, list):
                    items = [str(x) for x in j]
            except Exception:
                pass
        if not items:
            items = re.split(r"[\n\r；;]+|\s+\|\s+", s)
    else:
        return []

    out = []
    for line in items:
        t = str(line).strip()
        if not t:
            continue
        t = _CAND_EXPLAIN.split(t)[0].strip()        # 去掉「—— 全篇最扎心的一句…」推荐理由
        t = _CAND_NUMBER.sub("", t).strip()          # 去掉「1. 」「① 」
        t = t.replace("**", "").replace("`", "").strip()
        m = _CAND_BOOK.search(t)                    # 有书名号就只取书名号里的标题
        if m:
            t = m.group(1).strip()
        t = _CAND_TAG.sub("", t).strip()             # 去掉「（首推）」「（主推）」
        t = t.strip(" 　·-*—")
        if len(t) >= 2 and t not in out:
            out.append(t)
        if len(out) >= limit:
            break
    return out


def _read_json(p):
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _first_person(t):
    """第三人称转述 → 第一人称。工整的「她劝所有女人」这种改写不了的，至少别让人出戏。"""
    t = t.strip()
    t = re.sub(r"她的", "我的", t)
    t = re.sub(r"^她", "我", t)
    t = re.sub(r"他(?=[劝说讲])", "我", t)
    return t


def _clauses(text):
    out = []
    for part in PUNCT.split(str(text or "")):
        part = _first_person(part)
        part = part.strip(" 　")
        if not part:
            continue
        out.append(part)
    return out


def _overlap(a, b):
    """字符集合重合度（同一句的不同截法 ≈1.0，共用几个字的口播句 ≈0.5）。"""
    sa, sb = set(a), set(b)
    if not sa or not sb:
        return 0.0
    return len(sa & sb) / min(len(sa), len(sb))


def _score(c, first_person_bonus=True):
    n = len(c)
    s = 0.0
    if not 4 <= n <= MAX_LEN:
        return -99
    if re.match(r"^我", c) and first_person_bonus:
        s += 3.0
    if any(w in c for w in HOOK_WORDS):
        s += 2.5
    if re.search(r"\d", c):
        s += 1.0
    s -= abs(n - 9) * 0.15          # 9 字左右最舒服
    if re.search(r"[的了呢吗吧啊]$", c):
        s += 0.3                     # 口语语气更像她本人
    # ASR 断句的残片：「场了就散场了」这种以单字+就/了 开头的，不像话
    if re.match(r"^.[就好了]", c):
        s -= 2.5
    # 「劝所有女人」这类说教口吻用户明确不喜欢（2026-11-09），压掉
    if any(w in c for w in ("劝", "所有女人", "你们")):
        s -= 3.0
    return s


def _combo_score(a, b):
    """两句拼一条：平均分 + 两个钩子加成，长度按 12 字最舒服。"""
    return (_score(a) + _score(b)) / 2 + 1.0 - abs((len(a) + len(b) + 1) - 12) * 0.12


def build_candidates(ws, limit=3, with_source=False):
    """返回最多 limit 条候选（有序：第一条最像封面标题）。

    with_source=True 时返回 (list, source)，source ∈ feishu / agent / script。
    """
    cov = _read_json(os.path.join(ws, "2_分析", "封面.json")) or {}
    fei = _read_json(os.path.join(ws, "1_转录", "feishu_script.json")) or {}
    subs = _read_json(os.path.join(ws, "3_审核", "subtitles_final.json")) or {}

    # 2026-11-09 用户定：飞书「候选标题」列保存的是写稿时定稿的 3 条标题，
    # 表格里有就直接用，不再基于文案重新生成（表格里没有才走下面两级）。
    # 2026-11-12 补：飞书「封面文案」列是写稿时专为封面写的短句，比选题标题更贴题，
    # 有就放第一条当主推，「候选标题」列跟在后面作备选；页面只放 3 条，所以是
    # 「主推 + 前两条候选」，第三条候选仍留在表里可查。不硬截、不改字（写稿定稿口径）。
    # 两列都空才降级到 agent —— 那层是无人值守模型现场编的，质量不稳。
    fs_cands = parse_candidate_titles(
        fei.get("candidateTitles") or fei.get("candidate_titles") or "", limit)
    fs_cover = str(fei.get("coverTitle") or fei.get("封面文案") or "").strip()
    if fs_cover or fs_cands:
        merged = []
        for t in ([fs_cover] if fs_cover else []) + fs_cands:
            t = str(t).strip()
            if t and t not in merged:
                merged.append(t)
        return (merged[:limit], "feishu") if with_source else merged[:limit]

    # Agent 已经写了候选 → 直接用（它读得懂语义，比规则强）
    if isinstance(cov.get("candidates"), list):
        clean = [str(x).strip() for x in cov["candidates"] if str(x).strip()]
        clean = [c for c in clean if 4 <= len(c) <= MAX_LEN]
        if len(clean) >= 2:
            return (clean[:limit], "agent") if with_source else clean[:limit]

    title = str(cov.get("title") or fei.get("title") or "").strip()
    cues = [str(c.get("text") or "") for c in (subs.get("cues") or [])][:12]
    first_cue = cues[0] if cues else ""

    seeds = []          # (句子序号, 句内位置, 短句)
    for si, c in enumerate(cues[:20]):
        for pi, cl in enumerate(_clauses(c)):
            seeds.append((si, pi, cl))
    for pi, cl in enumerate(_clauses(title)):
        seeds.append((900 + 0, pi, cl))     # 标题单独算一句

    # 去重 + 打分
    seen, scored, meta = set(), [], {}
    for si, pi, c in seeds:
        c = c.strip()
        if not c or c in seen:
            continue
        seen.add(c)
        sc = _score(c)
        if sc > -50:
            scored.append((sc, c))
            meta[c] = (si, pi)
    scored.sort(key=lambda x: -x[0])

    # 单句与拼句一起排队：拼句常常比单句更像标题（「人生短短一程，只有身体这一样」）
    pool = [(sc, c, (c,)) for sc, c in scored]
    top = scored[:12]
    for i in range(len(top)):
        for j in range(len(top)):
            if i == j:
                continue
            a, b = top[i][1], top[j][1]
            sa, pa = meta.get(a, (-1, -1))
            sb, pb = meta.get(b, (-2, -2))
            # 只拼「同一句里的相邻两段」：跨句拼出来的东西读不通（实测「自己走路，卵巢癌中晚期14年」）
            if sa != sb or abs(pa - pb) != 1:
                continue
            if pa > pb:
                a, b = b, a
            combo = f"{a}，{b}"
            if len(combo) <= MAX_LEN:
                pool.append((_combo_score(a, b), combo, (a, b)))
    pool.sort(key=lambda x: -x[0])

    out, used = [], set()
    for sc, text, parts in pool:
        if text in out or used & set(parts):     # 别让三条都围绕同一句话
            continue
        # 也别给「我卵巢癌中晚期14年了」和「卵巢癌中晚期14年」这种近似重复
        if any(_overlap(text, o) > 0.85 for o in out):
            continue
        out.append(text)
        used |= set(parts)
        if len(out) >= limit:
            break
    # 兜底也要过同一套去重（不然后面会补出「卵巢癌中晚期14年」这种近似重复）
    def push(t):
        t = (t or "").strip()
        if not t or t in out:
            return
        if any(_overlap(t, o) > 0.85 for o in out):
            return
        out.append(t)

    # 3) 后面的高分短句（还没被用到的）
    for sc, c in scored:
        if len(out) >= limit:
            break
        push(c)

    # 4) 首句口播 / 标题按短句拼到 14 字
    if len(out) < limit and first_cue:
        t = _first_person(first_cue)
        if len(t) <= MAX_LEN:
            push(t)
    if len(out) < limit and title:
        acc = ""
        for part in _clauses(_first_person(title)):
            cand = (acc + "，" + part) if acc else part
            if len(cand) > MAX_LEN:
                break
            acc = cand
        push(acc)

    # 5) 还不够就硬截
    if len(out) < limit:
        push(_first_person(first_cue or title)[:MAX_LEN])
    return (out[:limit], "script") if with_source else out[:limit]


def main():
    import argparse
    ap = argparse.ArgumentParser(description="封面候选标题")
    ap.add_argument("ws")
    ap.add_argument("--json", action="store_true", help="只输出候选数组（旧口径）")
    ap.add_argument("--json-detail", action="store_true",
                    help='输出 {"candidates":[...], "source":"feishu|agent|script", "primary":"主推", "count":n}')
    a = ap.parse_args()
    if a.json_detail:
        cs, src = build_candidates(a.ws, with_source=True)
        print(json.dumps({"candidates": cs, "source": src,
                          "primary": cs[0] if cs else "", "count": len(cs)},
                         ensure_ascii=False, indent=1))
        return 0
    cs = build_candidates(a.ws)
    if a.json:
        print(json.dumps(cs, ensure_ascii=False, indent=1))
    else:
        for i, c in enumerate(cs, 1):
            print(f"{i}. {c}（{len(c)} 字）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
