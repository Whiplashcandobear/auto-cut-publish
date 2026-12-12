#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
inbox_ctl.py —— 收件站「开剪」的统一执行点（薄 CLI）

页面按钮、飞书群指令、本机终端 / WorkBuddy 对话，最终都调这里；
它是 HTTP 客户端，不直接写素材库台账 —— 台账只由 inbox_server.py 单进程写，
避免多进程并发把状态写坏。改端口用 INBOX_PORT（默认 8793）。

用法：
  python3 inbox_ctl.py list                  列出素材库（编号 / 片名 / 状态）
  python3 inbox_ctl.py status <id>          查一条
  python3 inbox_ctl.py cut <id>             排进开剪队列（串行，一次一条）
  python3 inbox_ctl.py name <id> "<片名>"   改片名备注
  python3 inbox_ctl.py retry <id>           失败条目重新排队
  python3 inbox_ctl.py recut <id>           已剪过的条目重剪（会重新转录）
  python3 inbox_ctl.py cancel <id>          取消排队

外部指令解析出编号后，用 `cut <id>` 调本脚本即可，
不要在 Hermes 里另行拼 hermes -z 提示词 —— 那会绕过串行队列和状态账本。
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

HOME = os.path.expanduser("~")
PROFILE = os.path.join(HOME, ".hermes", "profiles", "koubo")
TOKEN_FILE = os.path.join(PROFILE, "koubo_admin_token")
PORT = int(os.environ.get("INBOX_PORT", "8793"))
BASE = os.environ.get("INBOX_BASE") or ("http://127.0.0.1:%d" % PORT)


def token():
    try:
        return open(TOKEN_FILE, encoding="utf-8").read().strip()
    except OSError:
        return ""


def call(path, **params):
    q = dict(params)
    q["t"] = token()
    url = BASE + path + "?" + urllib.parse.urlencode(q)
    req = urllib.request.Request(url, method="POST" if path.startswith("/api/") and path != "/api/library" else "GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return {"ok": False, "error": "HTTP %d：%s" % (e.code, e.read().decode("utf-8", "ignore")[:200])}
    except (urllib.error.URLError, OSError, ValueError) as e:
        return {"ok": False, "error": "收件站连不上（%s）：%s" % (BASE, e)}


def show(items, only_id=None):
    if only_id is not None:
        items = [x for x in items if int(x.get("id", -1)) == int(only_id)]
        if not items:
            print("没有 #%s 这条" % only_id)
            return
    if not items:
        print("素材库还是空的。手机打开收件站页面传视频即可。")
        return
    for x in items:
        extra = ""
        if x.get("jobId"):
            extra = " · job %s" % x["jobId"]
        if x.get("error"):
            extra += " · %s" % x["error"]
        print("#%-3d [%s] %-28s %6.1f MB  %s%s"
              % (x["id"], x["statusText"], x["display"][:28], x["mb"], x["at"], extra))


def main(argv):
    cmd = (argv[0] if argv else "list").lower()
    if cmd in ("list", "ls", "status"):
        j = call("/api/library")
        if not j.get("ok"):
            print("读取失败：%s" % j.get("error"))
            return 1
        show(j.get("items", []), argv[1] if cmd == "status" and len(argv) > 1 else None)
        return 0
    if cmd in ("cut", "name", "retry", "recut", "cancel"):
        if len(argv) < 2 or not str(argv[1]).isdigit():
            print("用法：inbox_ctl.py %s <编号>%s" % (cmd, " \"<片名>\"" if cmd == "name" else ""))
            return 2
        item_id = int(argv[1])
        params = {"id": item_id}
        if cmd == "name":
            if len(argv) < 3:
                print("用法：inbox_ctl.py name <编号> \"<片名>\"")
                return 2
            params["title"] = argv[2]
        j = call("/api/" + cmd, **params)
        print(("✅ " + (j.get("label") or "#%d" % item_id) + " " + cmd + " 成功")
              if j.get("ok") else "❌ " + str(j.get("error") or "失败"))
        return 0 if j.get("ok") else 1
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
