#!/usr/bin/env python3
"""social-auto-upload 精简 CLI —— 只保留本项目真正用到的「视频号」一条链路。

为什么不用上游的 sau_cli.py：
  上游 CLI 在启动时就 import 全部 10 个平台上传器（baijiahao / alipay / bilibili /
  youtube / ks / weibo / hupu / xhs …），连带把 numpy、cv2、playwright、yt-dlp 等
  一大堆依赖都拉进来（上游 requirements.txt 有 80+ 项）。我们只发视频号，为此装
  一整套是明显的浪费。

  实测依赖闭包：tencent_uploader → patchright + conf + uploader.base_video +
  utils.base_social_media，后两者是纯标准库。**真正需要的第三方包只有 patchright**。

用法（与上游 `sau tencent ...` 参数保持一致，便于对照）：
    python sau_video_upload.py login        --account mom [--no-headless]
    python sau_video_upload.py check        --account mom
    python sau_video_upload.py upload-video --account mom \
        --file 成片.mp4 --title 标题 --tags a,b,c \
        [--desc 描述] [--short-title 短标题] [--draft] [--no-headless]

⚠️ 本脚本必须放在 vendor/social-auto-upload/ 下直接执行（sys.path[0] 需要是该目录，
   否则 `import conf` / `import uploader` 会失败）。
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from datetime import datetime
from pathlib import Path

from conf import BASE_DIR
from uploader.tencent_uploader.main import (
    TENCENT_PUBLISH_STRATEGY_IMMEDIATE,
    TencentVideo,
    cookie_auth as tencent_cookie_auth,
    tencent_setup,
)


def resolve_account_file(platform: str, account_name: str) -> Path:
    """账号 cookie 落位：<本目录>/cookies/<platform>_<account>.json

    ⚠️ 沿用上游 fork 补丁的写法：先判断再 mkdir。
       上游原写法 mkdir(exist_ok=True) 在 WorkBuddy 沙箱的 sitecustomize shim 下
       会抛 PermissionError(EEXIST)。
    """
    account_file = Path(BASE_DIR) / "cookies" / f"{platform}_{account_name}.json"
    if not account_file.parent.exists():
        account_file.parent.mkdir()
    return account_file


def parse_tags(raw_tags: str | None) -> list[str]:
    if not raw_tags:
        return []
    return [t.strip() for t in raw_tags.replace("，", ",").split(",") if t.strip()]


async def cmd_login(args: argparse.Namespace) -> int:
    account_file = resolve_account_file("tencent", args.account)
    detail = await tencent_setup(str(account_file), handle=True, return_detail=True,
                                 headless=not args.no_headless)
    print(f"✅ 登录完成: {account_file}")
    print(f"   {detail}")
    return 0


async def cmd_check(args: argparse.Namespace) -> int:
    account_file = resolve_account_file("tencent", args.account)
    ok = await tencent_cookie_auth(str(account_file))
    print(f"{'✅ cookie 有效' if ok else '❌ cookie 失效'}: {account_file}")
    return 0 if ok else 1


async def cmd_upload_video(args: argparse.Namespace) -> int:
    account_file = resolve_account_file("tencent", args.account)
    is_ready = await tencent_setup(str(account_file), handle=False)
    if not is_ready:
        print(f"❌ 视频号 cookie 缺失或已过期: {account_file}", file=sys.stderr)
        print(f"   先跑: python sau_video_upload.py login --account {args.account}", file=sys.stderr)
        return 1

    video_file = Path(args.file).expanduser().resolve()
    if not video_file.exists():
        print(f"❌ 成片不存在: {video_file}", file=sys.stderr)
        return 1

    # publish_date 沿用上游语义：0 = 立即发布
    publish_date = 0 if not args.schedule else datetime.fromisoformat(args.schedule)

    app = TencentVideo(
        title=args.title,
        file_path=str(video_file),
        tags=parse_tags(args.tags),
        publish_date=publish_date,
        account_file=str(account_file),
        category=args.category,
        is_draft=args.draft,
        desc=args.desc or "",
        thumbnail_path=str(Path(args.thumbnail).resolve()) if args.thumbnail else None,
        thumbnail_landscape_path=None,
        thumbnail_portrait_path=None,
        short_title=args.short_title,
        publish_strategy=TENCENT_PUBLISH_STRATEGY_IMMEDIATE,
        debug=args.debug,
        headless=not args.no_headless,
        collection_name=args.collection,
    )
    await app.tencent_upload_video()
    print(f"✅ 提交完成（{'存草稿' if args.draft else '发布'}）: {video_file.name}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="sau_video_upload",
        description="social-auto-upload 精简 CLI（本项目只用视频号一条链路）",
    )
    sub = p.add_subparsers(dest="command", required=True)

    login = sub.add_parser("login", help="扫码登录视频号并保存 cookie")
    login.add_argument("--account", default="mom")
    login.add_argument("--no-headless", action="store_true", help="显示浏览器窗口（扫码时需要）")
    login.set_defaults(func=cmd_login)

    check = sub.add_parser("check", help="检查 cookie 是否还有效")
    check.add_argument("--account", default="mom")
    check.set_defaults(func=cmd_check)

    up = sub.add_parser("upload-video", help="上传一条视频到视频号")
    up.add_argument("--account", default="mom")
    up.add_argument("--file", required=True)
    up.add_argument("--title", required=True)
    up.add_argument("--tags", default="")
    up.add_argument("--desc", default="")
    up.add_argument("--short-title", dest="short_title", default=None)
    up.add_argument("--category", default=None)
    up.add_argument("--collection", default=None)
    up.add_argument("--thumbnail", default=None, help="封面图路径")
    up.add_argument("--schedule", default=None, help="ISO 时间；不传=立即发布")
    up.add_argument("--draft", action="store_true", help="只存草稿，不发布")
    up.add_argument("--no-headless", dest="no_headless", action="store_true")
    up.add_argument("--debug", action="store_true", default=True)
    up.set_defaults(func=cmd_upload_video)
    return p


def main() -> int:
    args = build_parser().parse_args()
    return asyncio.run(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
