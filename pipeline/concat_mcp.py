#!/usr/bin/env python3
"""concat_mcp.py — Concat 的 MCP stdio 桥（Phase 0⑤）

背景：Concat 截至 0.2.6 未内置 MCP server（官方文档明示），官方给了
「concat-cli serve + 小 MCP 桥」方案（transports/mcp 页的 Python sketch）。
本文件是该 sketch 的工程化版本：工具集与官方 sketch 一致，另加
export_wait / preview_frame / project_close 三个实用工具。

前置：
  1. concat-cli serve 已启动（打印 token），或设 CONCAT_HOST/CONCAT_PORT
  2. 环境变量 CONCAT_API_TOKEN（serve 打印的 32 位十六进制 token）

注册（~/.workbuddy/mcp.json）：
  {"mcpServers": {"concat": {
     "command": "/Users/apple/.workbuddy/binaries/python/envs/default/bin/python",
     "args": ["<skill>/pipeline/concat_mcp.py"],
     "env": {"CONCAT_API_TOKEN": "<serve 打印的 token>"}}}}
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from mcp.server.fastmcp import FastMCP  # noqa: E402
from concat_rpc import RpcError, ServeRpc  # noqa: E402

HOST = os.environ.get("CONCAT_HOST", "127.0.0.1")
PORT = int(os.environ.get("CONCAT_PORT", "7420"))
TOKEN = os.environ.get("CONCAT_API_TOKEN", "")

mcp = FastMCP("concat")
_rpc = None


def api() -> ServeRpc:
    """惰性连接：首次工具调用时连上 concat-cli serve。"""
    global _rpc
    if _rpc is None:
        if not TOKEN:
            raise RpcError("缺少 CONCAT_API_TOKEN（concat-cli serve 启动时打印）")
        _rpc = ServeRpc(HOST, PORT, TOKEN)
    return _rpc


@mcp.tool()
def version() -> dict:
    """What this Concat build serves（apiVersion / 版本 / capabilities）。"""
    return api().call("version")


@mcp.tool()
def project_create(location: str, name: str, width: int = 1080, height: int = 1920,
                   rate_num: int = 30, rate_den: int = 1) -> dict:
    """创建并打开 Concat 项目（自动进 GUI 最近列表）。"""
    return api().call("project.create", location=location, name=name,
                      video={"width": width, "height": height,
                             "rateNum": rate_num, "rateDen": rate_den,
                             "colorSpace": "sdr"})


@mcp.tool()
def project_open(path: str) -> dict:
    """打开已存在的 Concat 项目文件夹。"""
    return api().call("project.open", path=path)


@mcp.tool()
def project_get(path: str) -> dict:
    """读取项目当前状态（EditorView：时间线/clips/tracks/media）。"""
    return api().call("project.get", path=path)


@mcp.tool()
def project_save(path: str) -> dict:
    """保存项目文档到磁盘。"""
    return api().call("project.save", path=path)


@mcp.tool()
def project_close(path: str, save: bool = True) -> dict:
    """关闭项目会话（GUI 编辑前务必先 close，避免 API 会话后写覆盖）。"""
    return api().call("project.close", path=path, save=save)


@mcp.tool()
def media_import(path: str, file: str) -> dict:
    """导入媒体文件到项目素材箱，返回 createdId（媒体 id）。"""
    return api().call("media.import", path=path, file=file)


@mcp.tool()
def media_probe(file: str) -> dict:
    """探测媒体文件信息（时长/分辨率/帧率/编码）。"""
    return api().call("media.probe", path=file)


@mcp.tool()
def edit_apply(path: str, command: dict) -> dict:
    """应用一条编辑命令（{"op": ...}，见 Concat 文档 Edit commands）。
    常用 op：addClip/addTextClip/trimClip/splitClips/removeClips(ripple)/
    updateClip(patch.filters 音频链 / patch.videoEffects 滤镜) /batch。"""
    return api().call("edit.apply", path=path, command=command)


@mcp.tool()
def catalogue_list(kind: str = "") -> list:
    """列出效果包及参数（kind: effect/filter/audio/transition/generator）。"""
    return api().call("catalogue.list", **({"kind": kind} if kind else {}))


@mcp.tool()
def preview_frame(path: str, time: float, width: int = 0, height: int = 0) -> dict:
    """合成某一帧为 PNG（核对字幕位置/美颜/构图；缺省内联返回 base64）。"""
    params = {"path": path, "time": time}
    if width and height:
        params.update({"width": width, "height": height})
    return api().call("preview.frame", **params)


@mcp.tool()
def export_run(path: str, output: str, width: int = 0, height: int = 0,
               codec: str = "hevc", crf: int = 18) -> dict:
    """渲染导出（返回 job 名；进度经 export.progress 事件，完成经 export.done）。
    竖屏 4K：width=源宽×2, height=源高×2（如 2160x3840）。一次一个导出任务。"""
    params = {"path": path, "output": output, "codec": codec, "crf": crf}
    if width and height:
        params.update({"width": width, "height": height})
    return api().call("export.run", **params)


@mcp.tool()
def export_wait(job: str, timeout_s: int = 1800) -> dict:
    """等待导出任务结束，返回 {'state': 'done'|'failed'|'timeout', ...事件参数}。"""
    state, p = api().wait_job(job, timeout=timeout_s)
    return {"state": state, **p}


if __name__ == "__main__":
    mcp.run()
