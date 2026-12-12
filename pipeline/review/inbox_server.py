#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
inbox_server.py —— 大视频收件站 / 素材库（绕开飞书消息资源下载的 ~30MB 上限，234037）

为什么存在：用户发几百 MB 的 1080p 原片到群里，机器人走
im/v1/messages/{id}/resources 下载会被飞书 API 拒（Downloaded file size exceeds
limit）。而原片本来就要在 Mac 本地剪，所以让手机浏览器直接把视频传到 Mac 的
固定目录，飞书群里只走文字通知。

2026-11-13 改造：从「上传即开剪的触发器」变成「素材库 + 显式开剪队列」。
  · 上传与开剪解耦：默认只存不剪，想剪哪条在页面上点「开剪」（或调 inbox_ctl.py）
  · 支持一次选多个视频：串行队列逐条传，每条独立 sid、.part 按 sid 隔离
  · 唯一真相源是 ~/.koubo/inbox_library.json（不再是目录里有没有文件）
  · 串行 worker 一次只跑一条 headless 接片，按条目回写审核链接，重复开剪按状态挡掉
  · 沿用 LOCALIZE_MODE=move（省空间）：开剪后原片被 run_cut.sh 剪切到工作区 素材/，
    台账会把 path 改指过去 —— 文件仍在、仍可重剪，只是不在收件目录里显示

接口：
  GET  /?t=<token>                                  上传页 / 素材库
  GET  /files?t= /api/library?t=                   素材库列表
  POST /upload?t=&name=&session=&offset=&total=     上传一个分块
  POST /upload/done?t=&name=&session=&total=
       [&process=0|1][&title=]                     校验 → 落盘 → 登记入库（默认不剪）
  POST /upload?t=&name=（无 session）                兼容单次整包（curl 调试用）
  POST /api/cut?t=&id=                             把某条排进开剪队列
  POST /api/name?t=&id=&title=                     改片名备注
  POST /api/retry?t=&id=                           失败条目重新排队

固定入口（2026-11-08）：http://<Bonjour 名>.local:8793/?t=<token>，走 mDNS 广播，
路由器换 DHCP IP 也不会失效；IP 真变了服务会自动往群里发带最新链接的提醒。
IPv4/IPv6 双栈监听（2026-11-11），.local 解析到 AAAA 时手机也能连。

token 读 ~/.koubo/koubo_admin_token。
收件目录 ~/Desktop/output/inbox/；上传中的分块在 <收件目录>/.parts/<sid>.part。
"""

import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

HOME = os.path.expanduser("~")
PROFILE = os.path.join(HOME, ".hermes", "profiles", "koubo")
TOKEN_FILE = os.path.join(PROFILE, "koubo_admin_token")
HERMES = os.path.join(HOME, ".local", "bin", "hermes")
INBOX_DIR = os.environ.get("INBOX_DIR") or os.path.join(HOME, "Desktop", "output", "inbox")
PARTS_DIR = os.path.join(INBOX_DIR, ".parts")
LOG_DIR = os.environ.get("INBOX_LOG_DIR") or PROFILE
PORT = int(os.environ.get("INBOX_PORT", "8793"))
DRY_RUN = os.environ.get("INBOX_DRY_RUN") == "1"
HERMES_HOME = PROFILE

# 素材库台账：唯一真相源。目录只是文件仓库，不再承载状态。
LIBRARY_FILE = os.environ.get("INBOX_LIBRARY_FILE") or os.path.join(PROFILE, "inbox_library.json")
LIB_LOCK = threading.RLock()
# 串行 worker 轮询间隔；开剪队列一次只跑一条（2026-11-13 用户定：质量 > 速度）
SUPERVISOR_POLL = max(1, int(os.environ.get("INBOX_SUPERVISOR_POLL", "3")))
CUT_TIMEOUT_MIN = float(os.environ.get("INBOX_CUT_TIMEOUT_MIN", "120"))

# headless 接片模型：默认置空 = 不给 hermes 传 -m / --provider，由 config.yaml 决定
INBOX_MODEL = os.environ.get("INBOX_MODEL", "")
INBOX_PROVIDER = os.environ.get("INBOX_PROVIDER", "")
# inbox_server.py 在 <skill>/pipeline/review/ 下，上溯三层即技能根目录
SKILL_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# ── 局域网入口稳定性（2026-11-08）────────────────────────────
NETWORK_STATE_FILE = os.environ.get("INBOX_NETWORK_STATE") or os.path.join(PROFILE, "inbox_network.json")
NOTIFY_IP_CHANGE = os.environ.get("INBOX_NOTIFY_IP_CHANGE", "1") != "0"
TAILSCALE_IP = "100.72.228.101"

# ── 接片进度提醒（2026-11-11 建 / 11-13 改为按条目）──────────────
OUTPUT_ROOT = os.environ.get("KOUBO_OUTPUT_ROOT") or os.path.join(HOME, "Desktop", "剪口播输出")
REVIEW_JOBS_FILE = os.environ.get("INBOX_REVIEW_JOBS_FILE") or os.path.join(PROFILE, "review_jobs.json")
PROGRESS_AFTER_MIN = float(os.environ.get("INBOX_PROGRESS_AFTER_MIN", "25"))
PROGRESS_ENABLED = os.environ.get("INBOX_PROGRESS", "1") != "0"

VIDEO_EXT = re.compile(r"\.(mp4|mov|mkv|webm|m4v)$", re.I)
STATUS_TEXT = {
    "stored": "已存·未剪", "queued": "排队中", "cutting": "接片中",
    "awaiting_review": "待审核", "failed": "失败", "done": "已完成",
}


def lan_ip():
    """当前局域网 IPv4（UDP 探测，不实际发包）；取不到返回空串"""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return ""


def bonjour_host():
    """Mac 的 Bonjour 名 <name>.local，不随 DHCP 租约变化"""
    try:
        out = subprocess.check_output(["/usr/sbin/scutil", "--get", "LocalHostName"],
                                      stderr=subprocess.DEVNULL, timeout=3)
        name = out.decode("utf-8", "ignore").strip()
        return (name + ".local") if name else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def entry_urls(token=""):
    """三个入口：fixed（首选，IP 无关）/ lan（备用）/ tailscale（外网）"""
    q = ("?t=" + token) if token else ""
    host = bonjour_host()
    ip = lan_ip()
    return {
        "fixed": "http://%s:%d/%s" % (host or ip or "127.0.0.1", PORT, q),
        "lan": ("http://%s:%d/%s" % (ip, PORT, q)) if ip else "",
        "tailscale": "http://%s:%d/%s" % (TAILSCALE_IP, PORT, q),
        "bonjour": host,
        "ip": ip,
    }


def check_ip_change(urls):
    """局域网 IP 变了 → 记状态 + 群里发最新链接；首次启动只记状态，不打扰"""
    state = {}
    try:
        with open(NETWORK_STATE_FILE, encoding="utf-8") as f:
            state = json.load(f) or {}
    except (OSError, ValueError):
        pass
    old = state.get("lan_ip") or ""
    now = urls["ip"]
    try:
        with open(NETWORK_STATE_FILE, "w", encoding="utf-8") as f:
            json.dump({"lan_ip": now, "bonjour": urls["bonjour"], "at": time.time()},
                      f, ensure_ascii=False)
    except OSError as e:
        log("⚠️ 网络状态写入失败: %s" % e)
    if not old or not now or old == now:
        return False
    log("🔄 局域网 IP 变化 %s → %s（旧的 IP 链接已失效）" % (old, now))
    if NOTIFY_IP_CHANGE and not DRY_RUN:
        notify_group(
            "📥 本机局域网地址变了（%s → %s），旧的上传链接打不开了。\n"
            "以后存这个固定链接，IP 再怎么变都不用改：%s\n"
            "备用（局域网）：%s" % (old, now, urls["fixed"], urls["lan"] or urls["tailscale"])
        )
        log("📨 已把最新入口发到群里")
    return True


FEISHU_CONFIG = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                             "feishu", "feishu_config.json")
CHAT_ID = os.environ.get("FEISHU_CHAT_ID", "")   # 群通知目标群；也可写 feishu_config.json 的 notify.chat_id


def log(msg):
    line = time.strftime("%Y-%m-%d %H:%M:%S ") + msg
    print(line, flush=True)
    try:
        with open(os.path.join(LOG_DIR, "inbox_server.log"), "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def read_token():
    try:
        return open(TOKEN_FILE, encoding="utf-8").read().strip()
    except OSError:
        return ""


# ─────────────────────────── 素材库台账 ───────────────────────────

def _empty_library():
    return {"version": 2, "nextId": 1, "items": []}


def load_library():
    """读台账；不存在/损坏时返回空库（不抛，不让上传页挂掉）"""
    with LIB_LOCK:
        try:
            with open(LIBRARY_FILE, encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict) and isinstance(d.get("items"), list):
                d.setdefault("version", 2)
                d.setdefault("nextId", 1 + max([int(x.get("id", 0)) for x in d["items"]] or [0]))
                return d
        except (OSError, ValueError, TypeError):
            pass
        return _empty_library()


def save_library(d):
    """原子写：临时文件 + os.replace，避免服务被 kill 时台账写半截"""
    with LIB_LOCK:
        tmp = LIBRARY_FILE + ".tmp"
        try:
            os.makedirs(os.path.dirname(LIBRARY_FILE), exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False, indent=1)
            os.replace(tmp, LIBRARY_FILE)
        except OSError as e:
            log("⚠️ 素材库写入失败: %s" % e)


def lib_all():
    """给外部线程/接口用的深拷贝，避免读到半改状态"""
    return json.loads(json.dumps(load_library()))


def lib_get(item_id):
    for x in load_library()["items"]:
        if int(x.get("id", -1)) == int(item_id):
            return x
    return None


def lib_add(name, path, size, title=""):
    """登记一条新素材，返回条目 dict。短号 #N 单调递增、不复用。"""
    with LIB_LOCK:
        d = load_library()
        item_id = int(d.get("nextId", 1))
        d["nextId"] = item_id + 1
        item = {
            "id": item_id,
            "uid": "v%s-%04d" % (time.strftime("%Y%m%d"), item_id),
            "name": name,
            "title": (title or "").strip()[:60],
            "path": path,
            "size": int(size),
            "status": "stored",
            "receivedAt": time.time(),
            "cutAt": None,
            "pid": None,
            "workspace": None,
            "jobId": None,
            "reviewUrl": None,
            "finishedAt": None,
            "progressNotified": False,
            "error": None,
        }
        d["items"].append(item)
        save_library(d)
        return item


def lib_update(item_id, **fields):
    """定点改一条；带状态变化日志。返回更新后的条目或 None。"""
    with LIB_LOCK:
        d = load_library()
        for x in d["items"]:
            if int(x.get("id", -1)) == int(item_id):
                old = x.get("status")
                x.update(fields)
                save_library(d)
                if old != x.get("status"):
                    log("🔄 #%d %s → %s" % (int(item_id), old, x.get("status")))
                return json.loads(json.dumps(x))
        return None


def lib_migrate():
    """兼容存量：把收件目录里已有、但台账没记的视频补登进来。"""
    with LIB_LOCK:
        d = load_library()
        known = {os.path.realpath(x.get("path", "")) for x in d["items"]}
        added = 0
        try:
            names = sorted(os.listdir(INBOX_DIR))
        except OSError:
            return
        for n in names:
            p = os.path.join(INBOX_DIR, n)
            if not os.path.isfile(p) or not VIDEO_EXT.search(n) or os.path.realpath(p) in known:
                continue
            stem = os.path.splitext(n)[0]
            title = "" if re.fullmatch(r"[\d_\-]+", stem or "") else stem[:60]
            item_id = int(d.get("nextId", 1))
            d["nextId"] = item_id + 1
            d["items"].append({
                "id": item_id, "uid": "v-migrated-%04d" % item_id, "name": n,
                "title": title, "path": p, "size": os.path.getsize(p),
                "status": "stored", "receivedAt": os.path.getmtime(p),
                "cutAt": None, "pid": None, "workspace": None, "jobId": None,
                "reviewUrl": None, "finishedAt": None, "progressNotified": False,
                "error": None,
            })
            added += 1
        if added:
            save_library(d)
            log("♻️ 兼容迁移：补登 %d 条已有视频到素材库" % added)


def lib_public(item):
    """给页面用的精简视图（不暴露本机绝对路径）"""
    return {
        "id": item.get("id"),
        "name": item.get("name", ""),
        "title": item.get("title") or "",
        "display": item.get("title") or item.get("name", ""),
        "mb": round(int(item.get("size") or 0) / 1048576.0, 1),
        "status": item.get("status"),
        "statusText": STATUS_TEXT.get(item.get("status"), item.get("status")),
        "at": time.strftime("%m-%d %H:%M", time.localtime(item.get("receivedAt") or time.time())),
        "jobId": item.get("jobId"),
        "reviewUrl": item.get("reviewUrl"),
        "error": item.get("error"),
    }


def fix_mojibake(s):
    """curl 直接塞 UTF-8 字节时 parse_qs 会当 latin-1 解，这里补救"""
    try:
        return s.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return s


def safe_name(name):
    name = fix_mojibake(unquote(name or ""))
    name = os.path.basename(name)
    name = re.sub(r"[\\/:*?\"<>|\x00-\x1f]", "_", name).strip() or "video.mp4"
    if not VIDEO_EXT.search(name):
        name += ".mp4"
    return name


def total_mb(p):
    try:
        return round(os.path.getsize(p) / 1048576.0, 1)
    except OSError:
        return 0


# ─────────────────────────── 上传页 / 素材库 UI ───────────────────────────

PAGE = r"""<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>视频收件站</title>
<style>
 body{font-family:-apple-system,'PingFang SC',sans-serif;background:#f7f5f2;margin:0;
      padding:calc(16px + env(safe-area-inset-top)) 16px 32px;color:#1f1d1a}
 h1{font-size:19px;margin:0 0 4px} .sub{font-size:13px;color:#6b6660;margin-bottom:16px;line-height:1.6}
 .card{background:#fff;border:1px solid #e6e1da;border-radius:14px;padding:16px;margin-bottom:14px}
 input[type=file]{width:100%;margin:8px 0 12px;font-size:15px}
 button{width:100%;padding:14px;border:0;border-radius:11px;background:#1f6feb;color:#fff;
        font-size:16px;font-weight:600}
 button:disabled{opacity:.5}
 .mini{width:auto;padding:7px 12px;font-size:13px;font-weight:500;border-radius:8px;margin:6px 6px 0 0}
 .mini.gray{background:#eeeae4;color:#44413c} .mini.warn{background:#fbe9e7;color:#a32d2d}
 #bar{height:9px;background:#eee6de;border-radius:5px;overflow:hidden;margin-top:12px;display:none}
 #fill{height:100%;width:0;background:#1f6feb;transition:width .3s}
 #msg{font-size:14px;margin-top:10px;line-height:1.6}
 ul{padding-left:0;margin:8px 0 0;list-style:none;font-size:14px}
 li{border-top:1px solid #f0ece6;padding:11px 0}
 li:first-child{border-top:0}
 .row{display:flex;align-items:center;gap:7px;flex-wrap:wrap;line-height:1.5}
 .tag{font-size:11px;padding:2px 7px;border-radius:6px;background:#eeeae4;color:#5f5e5a;white-space:nowrap}
 .s-queued{background:#e6f1fb;color:#185fa5} .s-cutting{background:#faeeda;color:#854f0b}
 .s-awaiting_review{background:#eaf3de;color:#3b6d11} .s-failed{background:#fcebeb;color:#a32d2d}
 .s-done{background:#e1f5ee;color:#0f6e56}
 .meta{font-size:12px;color:#8a857e;margin-top:4px;word-break:break-all;line-height:1.5}
 .ok{color:#2f8f4e} .err{color:#d93a3f} .hint{font-size:12px;color:#6b6660;line-height:1.6}
 a{color:#1f6feb;word-break:break-all}
 label.chk{display:flex;align-items:center;gap:8px;font-size:14px;margin:2px 0 10px}
 label.chk input{width:17px;height:17px}
</style></head><body>
<h1>📥 视频收件站</h1>
<div class="sub">一次可以选多个视频。<b>默认只传到 Mac 存着，不会自动开剪</b>；想剪哪条，在下面列表点「开剪」。</div>
<div class="card">
  <b>存这个链接（IP 变了也不用改）</b>
  <div style="margin:8px 0;font-size:13px;line-height:1.6;word-break:break-all">
    <a href="__FIXED_URL__">__FIXED_URL__</a>
  </div>
  <div class="hint">
    长按上面这行复制，存到书签或加到主屏幕。<b>这条要求手机和 Mac 连同一个 Wi-Fi。</b><br>
    打不开就试下面两条（都能直接点）：<br>
    ① 家里 Wi-Fi 直连（IP 换了会失效）：<a href="__LAN_URL__">__LAN_URL__</a><br>
    ② 不在家也能开（手机需开 Tailscale，IP 固定，最稳）：<a href="__TS_URL__">__TS_URL__</a>
  </div>
</div>
<div class="card">
  <input type="file" id="f" accept="video/*,.mp4,.mov,.mkv,.webm" multiple>
  <label class="chk"><input type="checkbox" id="auto"> 上传完立即开剪（不选就只存着）</label>
  <button id="go" onclick="upAll()">上传到 Mac mini</button>
  <div id="bar"><div id="fill"></div></div>
  <div id="msg">支持 mp4 / mov / mkv / webm，大小不限；逐条传，断线会自动续传。上传期间别锁屏、别切走。</div>
</div>
<div class="card"><b>素材库</b><div id="sum" class="hint" style="margin-top:6px">加载中…</div>
  <ul id="list"><li>加载中…</li></ul>
  <div class="hint" style="margin-top:10px">开剪后原片会移进该片的工作区（不占第二份空间），条目仍留在库里，可以重剪。</div>
</div>
<script>
var T=new URLSearchParams(location.search).get('t')||'';
var CHUNK=4*1024*1024;
var wl=null, busy=false;
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function msg(h,cls){document.getElementById('msg').innerHTML='<span class="'+(cls||'')+'">'+h+'</span>'}
function q(path,extra){return path+'?t='+encodeURIComponent(T)+(extra||'')}
function refresh(){
  fetch(q('/api/library')).then(function(r){return r.json()}).then(function(j){
    var items=j.items||[];
    document.getElementById('sum').textContent='共 '+items.length+' 条 · 已存 '+
      items.filter(function(e){return e.status==='stored'}).length+' 条未剪';
    var el=document.getElementById('list');
    if(!items.length){el.innerHTML='<li>（还没有视频）</li>';return}
    el.innerHTML=items.slice().reverse().map(function(e){
      var acts='';
      if(e.status==='stored'||e.status==='done') acts+='<button class="mini" onclick="cut('+e.id+')">开剪</button>';
      if(e.status==='queued') acts+='<button class="mini gray" onclick="cancel('+e.id+')">取消排队</button>';
      if(e.status==='failed') acts+='<button class="mini warn" onclick="retry('+e.id+')">重试</button>';
      if(e.status==='awaiting_review'&&e.reviewUrl) acts+='<a class="mini" style="display:inline-block;text-decoration:none" href="'+esc(e.reviewUrl)+'">打开审核页</a>';
      if(e.status==='awaiting_review'||e.status==='done') acts+='<button class="mini warn" onclick="recut('+e.id+')">重剪</button>';
      acts+='<button class="mini gray" onclick="rename('+e.id+',\'' + esc(e.title).replace(/'/g,"\\'") + '\')">改片名</button>';
      var line='<div class="row"><span class="tag s-'+esc(e.status)+'">'+esc(e.statusText)+'</span>'
        +'<b>#'+e.id+'</b> '+esc(e.display)+'</div>'
        +'<div class="meta">'+esc(e.name)+' · '+e.mb+' MB · 收到 '+esc(e.at)
        +(e.error?' · <span class="err">'+esc(e.error)+'</span>':'')+'</div>'
        +'<div>'+acts+'</div>';
      return '<li>'+line+'</li>';
    }).join('');
  }).catch(function(){document.getElementById('list').innerHTML='<li>（列表加载失败）</li>'});
}
function post(kind,id,extra,done){
  fetch(q('/api/'+kind,'&id='+id+(extra||'')),{method:'POST'}).then(function(r){return r.json()})
    .then(function(j){if(!j.ok) alert(j.error||'操作失败');if(done)done(j);refresh()})
    .catch(function(e){alert('请求失败：'+e.message);refresh()});
}
function cut(id){if(confirm('把 #'+id+' 排进开剪队列？'))post('cut',id)}
function recut(id){if(confirm('#'+id+' 会重新转录、重新做语义决策（要再等一段时间，也会再花一次转录费用）。确定重剪？'))post('recut',id)}
function retry(id){post('retry',id)}
function cancel(id){post('cancel',id)}
function rename(id,old){
  var v=prompt('给 #'+id+' 起个片名（方便以后认出来）',old||'');
  if(v===null)return;
  post('name',id,'&title='+encodeURIComponent(v.slice(0,60)));
}
async function keepAwake(){
  try{ if('wakeLock' in navigator) wl=await navigator.wakeLock.request('screen'); }catch(e){}
}
document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible'&&wl===null)keepAwake()});
async function uploadOne(f,idx,n,auto){
  var sid=Date.now().toString(36)+Math.random().toString(36).slice(2,7)+'-'+idx;
  var total=f.size,off=0,tries=0;
  while(off<total){
    var end=Math.min(off+CHUNK,total);
    try{
      var r=await fetch(q('/upload','&name='+encodeURIComponent(f.name)+'&session='+sid
             +'&offset='+off+'&total='+total),{method:'POST',body:f.slice(off,end)});
      if(!r.ok) throw new Error('HTTP '+r.status);
      var j=await r.json();
      if(!j.ok) throw new Error(j.error||'服务端拒绝');
      off=end;tries=0;
      var pct=Math.round(((idx-1)+off/total)/n*100);
      document.getElementById('fill').style.width=pct+'%';
      msg('第 '+idx+'/'+n+' 条「'+f.name+'」已传 '+(off/1048576).toFixed(0)+' / '
          +(total/1048576).toFixed(0)+' MB（总 '+pct+'%）…');
    }catch(e){
      tries++;
      if(tries>8) throw new Error(e.message);
      msg('网络抖动，第 '+tries+' 次重试…','err');
      await new Promise(function(s){setTimeout(s,1500*tries)});
    }
  }
  var r2=await fetch(q('/upload/done','&name='+encodeURIComponent(f.name)+'&session='+sid
        +'&total='+total+'&process='+(auto?'1':'0')),{method:'POST'});
  var j2=await r2.json();
  if(!j2.ok) throw new Error(j2.error||'收尾失败');
  return j2.id;
}
async function upAll(){
  if(busy)return;
  var fs=Array.prototype.slice.call(document.getElementById('f').files||[]);
  if(!fs.length){msg('先选视频','err');return}
  busy=true;var go=document.getElementById('go');go.disabled=true;
  document.getElementById('bar').style.display='block';
  document.getElementById('fill').style.width='0';
  await keepAwake();
  var auto=document.getElementById('auto').checked,okn=0;
  for(var i=0;i<fs.length;i++){
    try{ await uploadOne(fs[i],i+1,fs.length,auto); okn++ }
    catch(e){ msg('第 '+(i+1)+' 条「'+fs[i].name+'」中断：'+e.message+'。已完成的 '+okn+' 条已存好，可重新选它续传。','err'); break }
  }
  if(okn===fs.length){
    document.getElementById('fill').style.width='100%';
    msg('✅ '+okn+' 条全部存到 Mac mini'+(auto?'，已排进开剪队列，剪好群里发审核链接。':'，暂未开剪。想剪哪条在下面点「开剪」。'),'ok');
  }
  if(fs.length>1&&okn<fs.length) msg('已完成 '+okn+'/'+fs.length+' 条（前面传好的都在库里），最后一条可重新选它续传。','err');
  refresh();go.disabled=false;busy=false;
  if(wl){try{wl.release()}catch(e){} wl=null}
}
refresh();setInterval(refresh,6000);
</script></body></html>"""


class DualStackServer(ThreadingHTTPServer):
    """IPv4 + IPv6 双栈监听（2026-11-11）"""
    address_family = socket.AF_INET6
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 64

    def server_bind(self):
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        except (AttributeError, OSError):
            pass
        super().server_bind()


class Handler(BaseHTTPRequestHandler):
    server_version = "KouboInbox/2.0"

    def log_message(self, fmt, *args):
        pass

    def _auth(self, qs):
        t = (qs.get("t") or [""])[0]
        return bool(t) and t == read_token()

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        u = urlparse(self.path)
        qs = parse_qs(u.query)
        if not self._auth(qs):
            self.send_response(404)
            self.end_headers()
            return
        if u.path in ("/", "/index.html"):
            urls = entry_urls(read_token())
            body = (PAGE.replace("__FIXED_URL__", urls["fixed"])
                        .replace("__LAN_URL__", urls["lan"] or urls["tailscale"])
                        .replace("__TS_URL__", urls["tailscale"])).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store, must-revalidate")
            self.end_headers()
            self.wfile.write(body)
            return
        if u.path in ("/files", "/api/library"):
            items = [lib_public(x) for x in lib_all()["items"]]
            # /files 是旧接口，保持 {files:[...]} 形状，另附 items 供新页面用
            return self._json(200, {"ok": True, "items": items,
                                    "files": [{"name": x["name"], "mb": x["mb"]} for x in items]})
        self.send_response(404)
        self.end_headers()

    def _write_body(self, dest, offset=None):
        """把请求体写到 dest（offset 给定时按偏移续写），返回写入字节数"""
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise ValueError("空请求体")
        mode = "r+b" if (offset is not None and os.path.exists(dest)) else "wb"
        with open(dest, mode) as f:
            if offset is not None:
                f.seek(0, os.SEEK_END)
                if f.tell() != offset:
                    f.truncate(offset)      # 断点错位：以客户端 offset 为准
                f.seek(offset)
            seen = 0
            while seen < length:
                chunk = self.rfile.read(min(1 << 20, length - seen))
                if not chunk:
                    raise ConnectionError("连接中断")
                f.write(chunk)
                seen += len(chunk)
        return seen

    def _api(self, path, qs):
        """状态变更接口：只认整数 id，绝不接受路径参数（避免任意文件操作）"""
        try:
            item_id = int((qs.get("id") or ["0"])[0])
        except ValueError:
            return self._json(400, {"ok": False, "error": "id 非法"})
        item = lib_get(item_id)
        if not item:
            return self._json(404, {"ok": False, "error": "没有 #%d 这条" % item_id})

        if path == "/api/cut":
            return self._json(200, request_cut(item_id))
        if path == "/api/retry":
            if item["status"] != "failed":
                return self._json(409, {"ok": False, "error": "只有失败的条目能重试"})
            return self._json(200, request_cut(item_id, force=True))
        if path == "/api/recut":
            # 已发审核链接的条目想重剪：会重新跑一遍转录/语义决策，前端已二次确认
            if item["status"] not in ("awaiting_review", "done"):
                return self._json(409, {"ok": False, "error": "这条没剪过，用「开剪」就行"})
            return self._json(200, request_cut(item_id, force=True))
        if path == "/api/cancel":
            if item["status"] != "queued":
                return self._json(409, {"ok": False, "error": "只有排队中的条目能取消"})
            lib_update(item_id, status="stored", error=None)
            return self._json(200, {"ok": True})
        if path == "/api/name":
            title = fix_mojibake((qs.get("title") or [""])[0]).strip()[:60]
            lib_update(item_id, title=title)
            log("✏️ #%d 片名改为「%s」" % (item_id, title or "（清空）"))
            return self._json(200, {"ok": True, "title": title})
        return self._json(404, {"ok": False, "error": "未知接口"})

    def _register(self, name, dest, size, do_process, title=""):
        """落盘后的共同动作：登记台账 → 可选入队 → 群通知"""
        item = lib_add(name, dest, size, title=title)
        log("📥 #%d 收齐 %s（%.1f MB，%s）"
            % (item["id"], dest, size / 1048576.0, "立即开剪" if do_process else "只存不剪"))
        queued = False
        if do_process:
            r = request_cut(item["id"])
            queued = bool(r.get("ok"))
        return {"ok": True, "id": item["id"], "path": dest,
                "mb": total_mb(dest), "started": False, "queued": queued}

    def do_POST(self):
        u = urlparse(self.path)
        qs = parse_qs(u.query)
        if not self._auth(qs):
            self.send_response(404)
            self.end_headers()
            return
        os.makedirs(INBOX_DIR, exist_ok=True)
        os.makedirs(PARTS_DIR, exist_ok=True)
        if u.path.startswith("/api/"):
            return self._api(u.path, qs)

        name = safe_name((qs.get("name") or ["video.mp4"])[0])
        session = (qs.get("session") or [""])[0]
        title = fix_mojibake((qs.get("title") or [""])[0]).strip()[:60]
        # 2026-11-13：.part 按 session 隔离，批量上传同名/重传不再互相覆盖
        sid = re.sub(r"[^A-Za-z0-9_.-]", "_", session)[:80] or "single"
        part = os.path.join(PARTS_DIR, sid + ".part")

        # ── 收尾：校验大小 → 落正式文件 → 登记入库（默认不触发接片）──
        if u.path == "/upload/done":
            total = int((qs.get("total") or ["0"])[0] or 0)
            if not os.path.exists(part):
                return self._json(400, {"ok": False, "error": "没有找到上传中的文件"})
            got = os.path.getsize(part)
            if total and got != total:
                return self._json(409, {"ok": False, "error": "大小不符（%d/%d），继续传" % (got, total)})
            do_process = (qs.get("process") or ["0"])[0] == "1"
            dest = os.path.join(INBOX_DIR, name)
            if os.path.exists(dest):
                stem, ext = os.path.splitext(name)
                dest = os.path.join(INBOX_DIR, "%s_%s%s" % (stem, time.strftime("%H%M%S"), ext))
            os.replace(part, dest)
            return self._json(200, self._register(os.path.basename(dest), dest, got,
                                                  do_process, title=title))

        if u.path != "/upload":
            self.send_response(404)
            self.end_headers()
            return

        # ── 分块 ──
        if session:
            offset = int((qs.get("offset") or ["0"])[0] or 0)
            if offset == 0 and os.path.exists(part):
                os.remove(part)              # 新一轮上传，从头来
            try:
                n = self._write_body(part, offset=offset)
            except (ValueError, ConnectionError) as e:
                return self._json(400, {"ok": False, "error": str(e)})
            return self._json(200, {"ok": True, "received": os.path.getsize(part), "chunk": n})

        # ── 兼容：单次整包（curl 调试）──
        dest = os.path.join(INBOX_DIR, name)
        if os.path.exists(dest):
            stem, ext = os.path.splitext(name)
            dest = os.path.join(INBOX_DIR, "%s_%s%s" % (stem, time.strftime("%H%M%S"), ext))
        try:
            self._write_body(dest)
        except (ValueError, ConnectionError) as e:
            return self._json(400, {"ok": False, "error": str(e)})
        size = os.path.getsize(dest)
        do_process = (qs.get("process") or ["0"])[0] == "1"
        return self._json(200, self._register(os.path.basename(dest), dest, size,
                                              do_process, title=title))


# ─────────────────────────── 接片队列 ───────────────────────────

def _local_stamp(t):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t))


def review_link_sent(started_at, item=None):
    """台账里出现晚于本次启动时刻的新 job = 审核链接已发出。
    优先按条目已记下的 jobId / 工作区匹配，串行队列保证同一时刻只有一个新 job。
    """
    try:
        with open(REVIEW_JOBS_FILE, encoding="utf-8") as f:
            jobs = json.load(f)
    except (OSError, ValueError):
        return None
    if not isinstance(jobs, list):
        return None
    threshold = _local_stamp(started_at)
    stem = os.path.splitext(os.path.basename((item or {}).get("path") or ""))[0]
    for j in jobs:
        if not isinstance(j, dict):
            continue
        s = str(j.get("createdAt") or "").replace("T", " ")[:19]
        if not s or s < threshold:
            continue
        if item and item.get("jobId") and j.get("jobId") == item["jobId"]:
            return j
        ws = str(j.get("localWs") or "")
        vn = str(j.get("videoName") or "")
        if item and item.get("workspace") and item["workspace"] in ws:
            return j
        if stem and (stem in ws or stem in vn):
            return j
        if not item:
            return j
    return None


def find_workspace(video_path, started_at):
    """找本次接片新建的工作区：目录名含视频 stem，且 mtime 不早于启动时刻。
    串行队列下同一时刻只可能有一个新工作区，避免旧版并发时 ls -dt 挑错。
    """
    stem = os.path.splitext(os.path.basename(video_path))[0]
    try:
        names = os.listdir(OUTPUT_ROOT)
    except OSError:
        return ""
    cands = []
    for n in names:
        d = os.path.join(OUTPUT_ROOT, n)
        if not os.path.isdir(d):
            continue
        try:
            m = os.path.getmtime(d)
        except OSError:
            continue
        if m < started_at - 60:
            continue
        cands.append((m, bool(stem) and stem in n, d))
    if not cands:
        return ""
    matched = [c for c in cands if c[1]]
    return max(matched or cands)[2]


def progress_stage(ws_root):
    """按产物落盘情况判断「当前到第几步」，返回 (编号, 名称, 明细)。"""
    w = os.path.join(ws_root, "剪口播") if ws_root else ""

    def has(rel):
        return bool(w) and os.path.exists(os.path.join(w, rel))

    if not w or not os.path.isdir(w):
        return "①", "转录 / 匹配文案", "工作区还在建"
    if not has(os.path.join("1_转录", "subtitles_words.json")):
        return "①", "转录 / 匹配文案", "正在转录原片"
    if not has(os.path.join("2_分析", "决策输入.md")):
        return "②", "汇总决策材料", "转录已完成"
    five = ["错别字更正.json", "边界审查/decisions.json", "speech_errors.json", "字幕断句.json", "封面.json"]
    done = sum(1 for f in five if has(os.path.join("2_分析", f)))
    if done < 5:
        return "③", "语义决策", "5 个决策文件已写 %d 个" % done
    if not has(os.path.join("3_审核", "subtitles_final.json")):
        return "③", "语义决策", "决策文件已齐，正在做自检 / 字幕终检"
    if not has(os.path.join("3_审核", "bundle")):
        return "④", "打包上传审核包", "字幕已导出，正在打包"
    return "⑤", "发审核链接", "审核包已打包，马上发到群里"


def request_cut(item_id, force=False):
    """唯一的开剪入口：页面按钮 / inbox_ctl.py /（后续）飞书群指令都落到这里。
    只改状态入队，真正启动由 supervisor 串行执行 —— 台账只由本进程写，无并发写风险。
    """
    with LIB_LOCK:
        item = lib_get(item_id)
        if not item:
            return {"ok": False, "error": "没有 #%d 这条" % item_id}
        st = item.get("status")
        if st in ("queued", "cutting"):
            return {"ok": False, "error": "#%d 已经在%s，别重复点" % (item_id, STATUS_TEXT.get(st, st))}
        if st == "awaiting_review" and not force:
            return {"ok": False, "error": "#%d 已发审核链接；要重剪请先确认，避免重复烧转录" % item_id}
        if not os.path.isfile(item.get("path") or ""):
            return {"ok": False, "error": "#%d 的原片不在了（%s），检查一下工作区" % (item_id, item.get("path"))}
        label = "#%d %s" % (item_id, item.get("title") or name_label(item.get("path") or "") or item["name"])
        lib_update(item_id, status="queued", error=None, finishedAt=None,
                   jobId=None, reviewUrl=None, progressNotified=False)
        log("▶ %s 已排进开剪队列（串行，前面有片会等）" % label)
        if not DRY_RUN:
            notify_group("📥 %s 排进开剪队列，Mac mini 一次剪一条，剪好把审核链接发群里。" % label)
        return {"ok": True, "id": item_id, "status": "queued", "label": label}


def start_pipeline(video_path, entry=None):
    """启动 headless 接片（A 分支）。返回 pid；DRY_RUN 返回 0。"""
    label = ""
    if entry:
        label = "#%d %s" % (entry["id"], entry.get("title") or name_label(video_path) or entry["name"])
    if DRY_RUN:
        log("🧪 [dry-run] 本应启动接片流程：%s %s" % (label, video_path))
        return 0
    skill = SKILL_ROOT
    prompt = (
        f"inbox 素材库 {label or '收到新视频'}：{video_path}。按执行 Agent 的「自动接片」流程处理，"
        "严格按下面 5 步走，不要自由探索：\n"
        f"① 环境核对，然后 RUN_STAGE=analysis bash {skill}/pipeline/run_cut.sh <该视频>"
        "（一条命令完成转录/飞书文案匹配/分析）。\n"
        f"② node {skill}/pipeline/cut/collect_decision_inputs.js \"<工作区>/剪口播\""
        "（把决策材料一次性汇总成一份文件，只读）。\n"
        "③ 只读【一份】 <工作区>/剪口播/2_分析/决策输入.md，严格按第 8 节 schema 写出同目录的 "
        "错别字更正.json、边界审查/decisions.json、speech_errors.json、字幕断句.json、封面.json（ASR-only 时封面必写）。"
        "**顺序不能反：先按 §2.2 修正识别稿的识别错误**（字幕里的错字是 ASR 认错了，不是用户写错/说错；"
        "有文案就对照文案逐字稿（飞书表匹配或本地文件夹兜底，读 1_转录/feishu_script.json 的 source）逐句找识别稿哪里认错/多说/重说，ASR-only 就按语义判断同音误识别）；"
        "**以你的语义判断为准，脚本自动更正只是起点/候选**（全局对齐会滑位），你可以覆盖、撤销、补充。"
        "把「词下标→正字」写进 错别字更正.json 并先跑 merge_corrections.js；"
        "**再写字幕断句.json**——断句行必须用修好的正字。断句是纯文本、只定分行，"
        "在断句里写对正字不算修正了识别错误：字幕文字只认 words.json + script_corrections.json，"
        "validate_decisions.js 会逐字比对，一对一单字差异没落地直接 FAIL。"
        "字幕断句.json 按 §2.5 做语义分行：有文案就对比文案逐字稿＋识别稿，ASR-only 就直接按识别稿的语义断"
        "（按句意/转折/列举/语气停顿分）；这版分行会随审核包给用户逐行审、她还能手动合并／拆分，出片按她审过的来，别按字数硬切。\n"
        f"③b 写齐后先跑合并：node {skill}/pipeline/cut/merge_corrections.js \"<工作区>/剪口播\""
        "（把 错别字更正.json 并进 script_corrections.json，别手改那个文件）；"
        f"再跑自检：node {skill}/pipeline/cut/validate_decisions.js \"<工作区>/剪口播\"；"
        "有 FAIL 就地改并重跑，通过后才进 ④。**不要自己手写临时校验脚本**（11-11 两次返工都是手写代码出错）。\n"
        f"④ KOUBO_SUB_BASIS=review node {skill}/transcribe/scripts/export_final_subtitles.js \"<工作区>/剪口播\"，"
        f"再 node {skill}/pipeline/review/build_review_bundle.js --ws \"<工作区>/剪口播\" "
        "--title <片名> --video \"<工作区>/素材/<原视频文件名>\" --upload --register"
        "（--video 必须指向工作区 素材/ 里的副本：收件站原文件在 ① 已被剪切走，"
        "填原路径会让打包找不到源视频、审核页左上角没有封面图，也打不开改封面标题的入口；"
        "不写 --video 也行，打包脚本会自动在 素材/ 里找。"
        "打包脚本会核对字幕基准与 wordIdxs，不符合自动按定版文本重导一次）。\n"
        f"⑤ node {skill}/pipeline/review/notify_review.js --url <审核链接> --title <片名> "
        "--duration <决策输入.md 头部给的时长>；**若本条是 ASR-only 必须带 --asr-only**，"
        "然后停，不要出片。\n"
        "无人值守纪律（2026-11-11 修订，只管绕路、不卡次数）：**不设模型往返 / 工具调用次数上限**——"
        "语义决策需要几轮就跑几轮，别为省次数草率收口，更不许「超预算改用脚本默认决策」。"
        "只读 ② 汇总出的那一份决策输入.md；禁止 skill_view / search_files 翻规则、"
        "禁止逐文件 cat 素材、禁止把整篇逐字稿反复贴回上下文。"
        "5 个决策文件写齐并自检后立刻跑 ④ 的确定性收尾命令，不做开放式「再检查一下」；"
        "拿不准的重说可以逐案听审、结论一次性写回。模型单次推理 3~8 分钟属正常，慢 ≠ 失败，不要主动降级。"
    )
    if not os.path.exists(HERMES):
        log("❌ 找不到 hermes（%s），接片流程没起来" % HERMES)
        raise RuntimeError("hermes 不存在：%s" % HERMES)
    logf = open(os.path.join(LOG_DIR, "inbox_pipeline.log"), "ab")
    env = dict(os.environ, HERMES_HOME=HERMES_HOME)
    env["PATH"] = os.path.dirname(HERMES) + os.pathsep + env.get("PATH", "")
    cmd = [HERMES, "-z", prompt]
    if INBOX_MODEL:
        cmd += ["-m", INBOX_MODEL]
    if INBOX_PROVIDER:
        cmd += ["--provider", INBOX_PROVIDER]
    try:
        proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT,
                                cwd=LOG_DIR, env=env, start_new_session=True)
    except OSError as e:
        log("❌ 接片流程启动失败：%s" % e)
        raise
    log("🚀 %s 已启动 headless 接片流程（pid %d，模型 %s）"
        % (label or "视频", proc.pid, INBOX_MODEL or "config 默认"))
    return proc.pid


def _pid_alive(pid):
    if not pid:
        return False
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError):
        return False


def _start_one(item):
    """supervisor：真正启动一条。失败直接标 failed，不阻塞后面的队列。"""
    item_id = item["id"]
    path = item.get("path") or ""
    if not os.path.isfile(path):
        lib_update(item_id, status="failed", error="原片不在了：%s" % path, finishedAt=time.time())
        return
    now = time.time()
    lib_update(item_id, status="cutting", cutAt=now, pid=None, workspace=None,
               jobId=None, reviewUrl=None, finishedAt=None, progressNotified=False, error=None)
    try:
        pid = start_pipeline(path, item)
    except Exception as e:  # noqa: BLE001
        lib_update(item_id, status="failed", error="接片启动失败：%s" % e, finishedAt=time.time())
        notify_group("⚠️ #%d 开剪没启动起来（%s）。视频还在，回收件站点「重试」就行。" % (item_id, e))
        return
    lib_update(item_id, pid=pid, cutAt=now)
    label = "#%d %s" % (item_id, item.get("title") or name_label(path) or item["name"])
    log("▶ %s 开始接片（串行队列，pid %s）" % (label, pid or "dry-run"))


def _finish_one(item, ok, reason=""):
    """把 cutting 收口：ok=已发审核链接 / 失败可重试。"""
    fields = {"finishedAt": time.time(), "pid": None}
    label = "#%d %s" % (item["id"], item.get("title") or name_label(item.get("path") or "") or item["name"])
    if ok:
        fields.update(status="awaiting_review", error=None)
        log("✅ %s 审核链接已发出，队列放行下一条" % label)
    else:
        fields.update(status="failed", error=reason or "接片中断")
        log("❌ %s 接片失败：%s" % (label, fields["error"]))
        notify_group("⚠️ %s 这条没剪完（%s）。视频还在，回收件站点「重试」就行。" % (label, fields["error"]))
    lib_update(item["id"], **fields)


def supervisor():
    """单线程管家：串行队列 + 回执 + 进度提醒。
    一次只让一条处于 cutting —— 工作区、review_jobs 台账、进度提醒都不会互相踩。
    """
    log("🧵 开剪队列 supervisor 启动（串行，轮询 %ds，进度提醒 %g 分钟）"
        % (SUPERVISOR_POLL, PROGRESS_AFTER_MIN))
    while True:
        try:
            items = lib_all()["items"]
            cutting = [x for x in items if x.get("status") == "cutting"]

            for item in cutting:
                item_id = item["id"]
                started = float(item.get("cutAt") or time.time())
                # ① 工作区：run_cut.sh 会剪切原片到 <工作区>/素材/，把台账路径改指过去
                #    （沿用 move 省空间，文件仍在、仍可重剪，只是不在收件目录）
                if not item.get("workspace"):
                    ws = find_workspace(item.get("path") or "", started)
                    if ws:
                        localized = os.path.join(ws, "素材", os.path.basename(item.get("path") or ""))
                        lib_update(item_id, workspace=ws,
                                   path=localized if os.path.isfile(localized) else item.get("path"))
                        item = lib_get(item_id) or item
                # ② 回执：按条目关联新 job，写回 jobId / 审核链接
                job = review_link_sent(started, item)
                if job:
                    # 只去掉结尾的 /剪口播，别用 replace —— 输出根目录叫「剪口播输出」，
                    # 整串 replace 会把 .../剪口播输出/... 改坏成 .../输出/...
                    ws_val = str(job.get("localWs") or "")
                    if ws_val.endswith("/剪口播"):
                        ws_val = ws_val[:-len("/剪口播")]
                    lib_update(item_id, jobId=job.get("jobId"), reviewUrl=job.get("url"),
                               workspace=ws_val or item.get("workspace"))
                    _finish_one(lib_get(item_id) or item, True)
                    continue
                # ③ 进度提醒：按条目发一次，文案带短号与片名（旧版靠全局 25 分钟猜）
                elapsed = (time.time() - started) / 60.0
                if PROGRESS_ENABLED and not item.get("progressNotified") and elapsed >= PROGRESS_AFTER_MIN:
                    label = "#%d %s" % (item_id, item.get("title") or name_label(item.get("path") or "") or item["name"])
                    stage = progress_stage(item.get("workspace"))
                    lib_update(item_id, progressNotified=True)
                    notify_group(
                        "⏳ %s 还在剪（已经跑了 %d 分钟），进度正常，不是卡住了。\n"
                        "📍 当前到第 %s 步：%s（%s）\n"
                        "剪完自动把审核链接发群里，不用催、也不用重新上传。" %
                        (label, int(elapsed), stage[0], stage[1], stage[2]))
                    continue
                # ④ 进程退出却没发链接 / 超时 → 失败可重试
                if DRY_RUN:
                    if elapsed * 60 >= 5:
                        _finish_one(item, True)
                    continue
                if not _pid_alive(item.get("pid")) and elapsed * 60 >= 30:
                    _finish_one(item, False, "接片进程已退出，但没发出审核链接")
                elif elapsed >= CUT_TIMEOUT_MIN:
                    _finish_one(item, False, "接片超过 %g 分钟，已停等人工确认" % CUT_TIMEOUT_MIN)

            # ⑤ 没有 cutting 才放行下一条（严格串行）
            if not [x for x in lib_all()["items"] if x.get("status") == "cutting"]:
                queued = [x for x in lib_all()["items"] if x.get("status") == "queued"]
                if queued:
                    queued.sort(key=lambda x: (float(x.get("receivedAt") or 0), int(x.get("id") or 0)))
                    _start_one(queued[0])
        except Exception as e:  # noqa: BLE001
            log("⚠️ supervisor 轮询异常（不影响服务）：%s" % e)
        time.sleep(SUPERVISOR_POLL)


# ─────────────────────────── 飞书群通知 ───────────────────────────

def _feishu_notify():
    """读 notify_review.js 同一份凭据；不可用就返回 None（不猜、不硬编码）。"""
    try:
        with open(FEISHU_CONFIG, encoding="utf-8") as f:
            n = (json.load(f) or {}).get("notify") or {}
    except (OSError, ValueError) as e:
        log("⚠️ 群通知跳过：读不到 %s（%s）" % (FEISHU_CONFIG, e))
        return None
    if not n.get("enabled", True):
        log("⚠️ 群通知跳过：feishu_config.json 里 notify.enabled=false")
        return None
    if not n.get("app_id") or not n.get("app_secret"):
        log("⚠️ 群通知跳过：feishu_config.json 缺 notify.app_id / notify.app_secret")
        return None
    return n


def _http_json(url, payload, headers=None, timeout=10):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    h = {"Content-Type": "application/json; charset=utf-8"}
    h.update(headers or {})
    req = urllib.request.Request(url, data=body, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def send_group(text):
    """真正发一条群消息；失败只记日志，绝不抛（上传成功不应被通知拖垮）。"""
    cfg = _feishu_notify()
    if not cfg:
        return
    chat = cfg.get("chat_id") or CHAT_ID
    try:
        tok = _http_json("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
                         {"app_id": cfg["app_id"], "app_secret": cfg["app_secret"]})
        if tok.get("code") != 0:
            log("⚠️ 群通知失败：取 tenant_access_token 失败 %s" % json.dumps(tok, ensure_ascii=False)[:200])
            return
        res = _http_json("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id",
                         {"receive_id": chat, "msg_type": "text",
                          "content": json.dumps({"text": text}, ensure_ascii=False)},
                         {"Authorization": "Bearer " + tok["tenant_access_token"]})
        if res.get("code") == 0:
            log("✅ 已发群通知：%s" % (res.get("data") or {}).get("message_id", ""))
        else:
            log("⚠️ 群通知失败：%s" % json.dumps(res, ensure_ascii=False)[:240])
    except (urllib.error.URLError, socket.timeout, OSError, ValueError, KeyError) as e:
        log("⚠️ 群通知异常：%s" % e)


def name_label(path):
    """给通知用的片名：纯数字/下划线的文件名（手机相册导出常见）不念出来。"""
    stem = os.path.splitext(os.path.basename(path))[0]
    if not stem or re.fullmatch(r"[\d_\-]+", stem):
        return ""
    return "《%s》" % stem


def notify_group(text):
    """异步发群：不阻塞上传响应（手机端要立刻看到"已收到"）。"""
    if DRY_RUN:
        log("🧪 [dry-run] 本应发群通知：%s" % text)
        return
    threading.Thread(target=send_group, args=(text,), daemon=True).start()


def main():
    token = read_token()
    if not token:
        print("缺 token：%s" % TOKEN_FILE)
        sys.exit(1)
    os.makedirs(INBOX_DIR, exist_ok=True)
    os.makedirs(PARTS_DIR, exist_ok=True)
    os.makedirs(LOG_DIR, exist_ok=True)
    lib_migrate()
    # 服务重启：cutting 无法确认接片进程状态，标失败等人工重试（绝不自动重跑，避免重复烧转录）
    with LIB_LOCK:
        d = load_library()
        changed = False
        for x in d["items"]:
            if x.get("status") == "cutting":
                x["status"] = "failed"
                x["error"] = "服务重启，接片中断；确认后点「重试」"
                x["pid"] = None
                x["finishedAt"] = time.time()
                changed = True
        if changed:
            save_library(d)
            log("♻️ 重启恢复：把中断的 cutting 条目标为 failed，等人确认再重试")
    urls = entry_urls(token)
    log("📦 inbox server 启动 端口=%d 收件目录=%s 素材库=%s" % (PORT, INBOX_DIR, LIBRARY_FILE))
    log("   模式: 上传只入库，默认不开剪；开剪走 /api/cut，串行一次一条")
    log("   ✅ 固定入口（IP 变了也不用改）: %s" % urls["fixed"].replace(token, "<token>"))
    log("   备用·局域网 IP: %s" % (urls["lan"].replace(token, "<token>") or "(未取到)"))
    log("   备用·外网 Tailscale: %s" % urls["tailscale"].replace(token, "<token>"))
    check_ip_change(urls)
    threading.Thread(target=supervisor, name="inbox-supervisor", daemon=True).start()
    try:
        httpd = DualStackServer(("::", PORT), Handler)
        log("   🌐 监听模式: IPv4/IPv6 双栈（.local 解析到 IPv6 也能连）")
    except OSError as e:
        log("   ⚠️ 双栈监听失败（%s），回退 IPv4-only；.local 在部分手机上仍可能打不开" % e)
        httpd = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
