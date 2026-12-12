#!/usr/bin/env python3
"""concat_rpc.py — Concat JSON-RPC 客户端（两种传输同一接口）

  OneshotRpc(cli)   concat-cli api 交互管道（无守护进程，适合一次性构建）
  ServeRpc(h,p,tok) concat-cli serve TCP socket（首行 auth，读线程+队列，
                   适合长驻/Agent 逐步调用——事件在调用间隙持续入队）

事件（export.progress/done 等）以通知形式到达，缓存在 rpc.events。
来源：Concat 开发者文档 JSON-RPC / MCP 页（transports）。
"""
import json
import os
import queue
import select
import socket
import subprocess
import tempfile
import threading
import time


class RpcError(Exception):
    pass


def _job_state(msg, job):
    """事件是否属于 job 且是终态；返回 None/'done'/'failed'。"""
    p = msg.get("params", {})
    if p.get("job") != job:
        return None
    m = msg.get("method", "")
    if m.endswith(".done"):
        return "done"
    if m.endswith(".failed"):
        return "failed"
    return None


class OneshotRpc:
    """concat-cli api 交互管道：写一行请求读一行回复；wait_job 用 select
    持续收 stdout（export.run 返回后事件仍在流出，不能停读）。"""

    def __init__(self, cli):
        if not os.path.exists(cli):
            raise RpcError(f"concat-cli 不存在: {cli}（先 cargo build -p concat-cli）")
        # stderr 不再 DEVNULL（2026-11-03）：concat-cli 崩溃/缺依赖时真正的原因
        # （panic / ffmpeg 报错）全走 stderr，丢掉后只剩一句「CLI 中途退出」，
        # 排查等于靠猜。改为落临时文件，出错时把尾部拼进 RpcError。
        self._err = tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace")
        self.proc = subprocess.Popen(
            [cli, "api"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=self._err, text=True, bufsize=1,
        )
        self._id = 0
        self.events = []

    def call(self, method, **params):
        self._id += 1
        req = {"jsonrpc": "2.0", "id": self._id, "method": method, "params": params}
        self.proc.stdin.write(json.dumps(req, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        while True:
            line = self.proc.stdout.readline()
            if not line:
                raise RpcError(f"{method}: CLI 中途退出{self._stderr_hint()}")
            msg = json.loads(line)
            if msg.get("id") == self._id:
                if "error" in msg:
                    raise RpcError(f"{method}: {msg['error']}")
                return msg.get("result")
            if "method" in msg:
                self.events.append(msg)

    def _stderr_hint(self, limit=800):
        """CLI 的 stderr 尾部，用于「中途退出」时给出真正原因。"""
        try:
            self._err.flush()
            self._err.seek(0)
            text = (self._err.read() or "").strip()
        except (OSError, ValueError):
            return ""
        if not text:
            return ""
        return "（stderr: " + text[-limit:] + "）"

    def _read_line(self, timeout):
        """select 等 timeout 秒；有数据返回一行，否则 None。"""
        r, _, _ = select.select([self.proc.stdout], [], [], timeout)
        if not r:
            return None
        line = self.proc.stdout.readline()
        return line if line else None

    def wait_job(self, job, on_progress=None, timeout=3600):
        deadline = time.time() + timeout
        last_log = 0.0
        while time.time() < deadline:
            line = self._read_line(0.3)
            if line is None:
                continue
            msg = json.loads(line)
            if "method" not in msg:
                continue
            self.events.append(msg)
            state = _job_state(msg, job)
            if state:
                return (state, msg.get("params", {}))
            if on_progress and msg.get("method", "").endswith(".progress") \
                    and time.time() - last_log > 5:
                on_progress(msg.get("params", {}))
                last_log = time.time()
        return ("timeout", {"job": job})

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=10)
        except Exception:  # noqa: BLE001
            self.proc.kill()
        try:
            self._err.close()
        except (OSError, ValueError):
            pass


class ServeRpc:
    """concat-cli serve TCP socket：首行 auth；读线程把每行入队，
    call() 与 wait_job() 都从队列消费（事件在间隙持续入队不丢失）。"""

    def __init__(self, host, port, token):
        self.sock = socket.create_connection((host, port), timeout=60)
        self.rf = self.sock.makefile("r")
        self._q = queue.Queue()
        self._id = 0
        self.events = []
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()
        self._id += 1
        self._send({"jsonrpc": "2.0", "id": self._id, "method": "auth",
                    "params": {"token": token}})
        reply = self._await(self._id)
        if "error" in reply:
            raise RpcError(f"auth 失败: {reply['error']}")

    def _send(self, obj):
        self.sock.sendall((json.dumps(obj, ensure_ascii=False) + "\n").encode())

    def _read_loop(self):
        while True:
            try:
                line = self.rf.readline()
            except Exception:  # noqa: BLE001
                return
            if not line:
                return
            try:
                self._q.put(json.loads(line))
            except Exception:  # noqa: BLE001
                continue

    def _await(self, want_id, timeout=120):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                msg = self._q.get(timeout=0.5)
            except queue.Empty:
                continue
            if msg.get("id") == want_id:
                return msg
            if "method" in msg:
                self.events.append(msg)
        raise RpcError(f"等待回复超时（id={want_id}）")

    def call(self, method, **params):
        self._id += 1
        self._send({"jsonrpc": "2.0", "id": self._id, "method": method,
                    "params": params})
        msg = self._await(self._id)
        if "error" in msg:
            raise RpcError(f"{method}: {msg['error']}")
        return msg.get("result")

    def wait_job(self, job, on_progress=None, timeout=3600):
        deadline = time.time() + timeout
        last_log = 0.0
        while time.time() < deadline:
            try:
                msg = self._q.get(timeout=0.5)
            except queue.Empty:
                continue
            if "method" not in msg:
                continue
            self.events.append(msg)
            state = _job_state(msg, job)
            if state:
                return (state, msg.get("params", {}))
            if on_progress and msg.get("method", "").endswith(".progress") \
                    and time.time() - last_log > 5:
                on_progress(msg.get("params", {}))
                last_log = time.time()
        return ("timeout", {"job": job})

    def close(self):
        try:
            self.sock.close()
        except Exception:  # noqa: BLE001
            pass


def make_rpc(transport="oneshot", cli=None, host="127.0.0.1", port=7420, token=""):
    if transport == "serve":
        if not token:
            raise RpcError("serve 模式需要 token")
        return ServeRpc(host, port, token)
    cli = cli or os.path.join(
        os.environ.get("CONCAT_SRC", "$PROJECTS/Concat"),
        "src", "target", "release", "concat-cli")
    return OneshotRpc(cli)
