#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""动态探测各发布平台的登录态所在 ego lite profile。

背景（2026-10-17 实测）：ego lite 升级/重装后，Chrome 导入的 profile 会被重新映射
（原 Profile 6/7 登录态 → 现 Profile 2），硬编码 profileId 每次都要人工排查改代码。
本脚本在发布前扫描 ego lite 数据目录，按「登录关键 cookie 是否存在」判定每个平台的
登录态落在哪个 profile，输出 JSON 供 publish_platform.js 动态覆盖。

用法:
  python3 detect_profiles.py [--out <json路径>] [--data-dir <ego数据目录>]

输出（--out 缺省打印到 stdout）:
  {"抖音": "Profile 2", "小红书": "Profile 2", "视频号": "Profile 2"}
  探测不到的平台为 null（调用方应报错提示用户登录，而不是用错的 profile 硬跑）。

判定依据（登录关键 cookie）:
  抖音     host_key='.douyin.com'      name='sessionid'（sid_guard 亦可）
  小红书   host_key='.xiaohongshu.com' name='web_session'（id_token 亦可）
  视频号   host_key='channels.weixin.qq.com' name='sessionid'（wxuin 亦可）

注意:
  - ego lite 浏览器运行中会锁住 Cookies 库，直接打开会失败 → 先复制到临时文件再读。
  - 数据目录可通过 EGO_DATA_DIR 环境变量或 --data-dir 覆盖（默认 ~/Library/Application
    Support/Citro Labs/ego lite）。
"""

import argparse
import json
import os
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path

# 平台 → 判定 SQL（Cookies 库路径自动搜索：0.6.0.12 起 Cookies 在 profile 根，旧版在 Network/ 下）
PLATFORM_RULES = {
    "抖音": "SELECT 1 FROM cookies WHERE host_key='.douyin.com' "
            "AND name IN ('sessionid','sid_guard','sessionid_ss') LIMIT 1",
    "小红书": "SELECT 1 FROM cookies WHERE host_key='.xiaohongshu.com' "
              "AND name IN ('web_session','id_token') LIMIT 1",
    "视频号": "SELECT 1 FROM cookies WHERE host_key='channels.weixin.qq.com' "
              "AND name IN ('sessionid','wxuin') LIMIT 1",
}

DEFAULT_DATA_DIR = Path.home() / "Library" / "Application Support" / "Citro Labs" / "ego lite"


def find_profile_dirs(data_dir: Path):
    """返回含 Cookies 库的 profile 目录（Default / Profile N）。"""
    out = []
    if not data_dir.is_dir():
        return out
    for child in sorted(data_dir.iterdir(), key=lambda p: (p.name != "Default", p.name)):
        if child.is_dir() and find_cookies_file(child):
            out.append(child)
    return out


def find_cookies_file(profile_dir: Path):
    """搜索 profile 目录下的 Cookies 库（排除 Cookies-journal / Safe Browsing Cookies）。"""
    candidates = []
    for hit in profile_dir.rglob("Cookies"):
        try:
            if hit.is_file() and "-journal" not in hit.name:
                candidates.append(hit)
        except OSError:
            continue
    return candidates[0] if candidates else None


def profile_has_login(profile_dir: Path, sql) -> bool:
    """复制 Cookies（浏览器运行中锁库）后查询登录 key。"""
    cookies_path = find_cookies_file(profile_dir)
    if not cookies_path:
        return False
    tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
    tmp.close()
    try:
        shutil.copy2(str(cookies_path), tmp.name)
        con = sqlite3.connect(f"file:{tmp.name}?mode=ro", uri=True)
        try:
            cur = con.execute(sql)
            return cur.fetchone() is not None
        finally:
            con.close()
    except (sqlite3.Error, OSError):
        return False
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", help="输出 JSON 文件路径（缺省打印 stdout）")
    ap.add_argument("--data-dir", default=os.environ.get("EGO_DATA_DIR") or str(DEFAULT_DATA_DIR),
                    help="ego lite 数据目录（默认 ~/Library/Application Support/Citro Labs/ego lite）")
    args = ap.parse_args()

    data_dir = Path(args.data_dir)
    profiles = find_profile_dirs(data_dir)
    if not profiles:
        print(f"⚠️ 未找到任何 ego lite profile 目录（{data_dir}）", file=sys.stderr)
        print(json.dumps({k: None for k in PLATFORM_RULES}, ensure_ascii=False))
        sys.exit(1)

    result = {}
    for platform, sql in PLATFORM_RULES.items():
        hit = None
        for p in profiles:
            if profile_has_login(p, sql):
                hit = p.name
                break
        result[platform] = hit
        if hit:
            print(f"  ✅ {platform}: 登录态位于「{hit}」", file=sys.stderr)
        else:
            print(f"  ⚠️ {platform}: 未探测到登录态（需要用户先在 ego lite 登录）", file=sys.stderr)

    payload = json.dumps(result, ensure_ascii=False, indent=2)
    if args.out:
        Path(args.out).write_text(payload, encoding="utf-8")
        print(f"  📄 已写 {args.out}", file=sys.stderr)
    else:
        print(payload)


if __name__ == "__main__":
    main()
