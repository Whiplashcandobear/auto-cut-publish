#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
term_audit.py — 背景资料术语对照审计（ASR-only 语义纠错的机械化第一步）

用法: python3 term_audit.py <工作区/剪口播> <背景资料/创作者.md> [--apply]

读创作者背景资料 frontmatter 的 misreads 映射（误识别词 → 正确词），
扫描 subtitles_words.json 全部词，找出误识别词的出现位置（支持整词命中
与跨词窗口命中），生成 corrections 建议。

  --apply   直接合并进 1_转录/script_corrections.json（否则只打印报告）

Agent 流程：①先跑本工具清掉术语层错误 ②再做自由语义 pass（同音/误切分）
③重建字幕断句.json ④逐字校验。任何一步都不可跳过术语审计。
"""
import json, os, re, sys

def parse_frontmatter(path):
    """极简 frontmatter 解析：只取 name / misreads（键值对块）"""
    text = open(path, encoding="utf-8").read()
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.S)
    if not m:
        return {}, ""
    fm, body = m.group(1), text[m.end():]
    name, misreads, in_misreads = None, {}, False
    for line in fm.splitlines():
        if re.match(r"^\S", line):
            in_misreads = line.startswith("misreads:")
            key = line.split(":", 1)[0].strip()
            if key == "name":
                name = line.split(":", 1)[1].strip()
            continue
        if in_misreads and re.match(r"^\s+\S+:", line):
            k, v = line.strip().split(":", 1)
            misreads[k.strip()] = v.strip()
    return {"name": name, "misreads": misreads}, body

def main():
    if len(sys.argv) < 3:
        print(__doc__); sys.exit(1)
    ws = sys.argv[1].rstrip("/")
    profile = sys.argv[2]
    apply = "--apply" in sys.argv

    fm, _ = parse_frontmatter(profile)
    misreads = fm.get("misreads") or {}
    if not misreads:
        print(f"· 背景资料 {profile} 无 misreads 映射，跳过术语审计")
        return
    print(f"📋 术语审计（创作者: {fm.get('name')}）误识别映射: {misreads}")

    words = json.load(open(f"{ws}/1_转录/subtitles_words.json"))
    corr_path = f"{ws}/1_转录/script_corrections.json"
    corr = {}
    if os.path.exists(corr_path):
        corr = json.load(open(corr_path)).get("corrections", {})

    def cur(i):  # 当前生效文本（已应用 corrections）
        return corr.get(str(i), words[i].get("text", ""))

    suggestions = {}
    for wrong, right in misreads.items():
        K, V = list(wrong), list(right)
        if len(K) != len(V):
            print(f"  ⚠️ 跳过长度不一致的映射 {wrong}→{right}"); continue
        n = len(K)
        # 用当前生效文本拼字流，带词回映
        chars = []   # [(char, word_idx, offset_in_word)]
        for i, w in enumerate(words):
            if w.get("isGap"): continue
            t = cur(i)
            for off, ch in enumerate(t):
                chars.append((ch, i, off))
        s = "".join(c for c, _, _ in chars)
        for m in re.finditer(re.escape(wrong), s):
            span = chars[m.start():m.end()]
            touched = {}   # word_idx -> {offset: new_char}
            for pos, (ch, wi, off) in enumerate(span):
                if ch != V[pos]:
                    touched.setdefault(wi, {})[off] = V[pos]
            for wi, offs in touched.items():
                old = cur(wi)
                new_chars = list(old)
                for off, nc in offs.items():
                    if off < len(new_chars): new_chars[off] = nc
                new = "".join(new_chars)
                if new != old:
                    ctx = "".join(c for c, _, _ in chars[max(0, m.start()-6):m.end()+6])
                    print(f"  ✏️ 词[{wi}] 「{old}」→「{new}」  上下文: …{ctx}…")
                    suggestions[str(wi)] = new

    if not suggestions:
        print("  ✓ 术语层无残留错误")
        return
    print(f"  共 {len(suggestions)} 处术语纠错建议")
    if apply:
        corr.update(suggestions)
        obj = {"source": "term_audit（背景资料术语对照）", "corrections": corr}
        open(corr_path, "w").write(json.dumps(obj, ensure_ascii=False, indent=1))
        print(f"  ✅ 已合并写入 {corr_path}（共 {len(corr)} 条）")
    else:
        print("  （预览模式，加 --apply 写入）")

if __name__ == "__main__":
    main()
