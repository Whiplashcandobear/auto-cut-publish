import os
from pathlib import Path

BASE_DIR = Path(__file__).parent.resolve()

# 小红书备用链路用的本地服务地址（仅 xhs 流程使用）
XHS_SERVER = os.environ.get("XHS_SERVER", "http://127.0.0.1:11901")


def _find_chrome() -> str | None:
    """定位本机 Chrome/Chromium。找不到就返回 None —— 交给 patchright 自带的 Chromium，
    但那样需要先 `patchright install chromium`。"""
    env = os.environ.get("CHROME_PATH")
    if env:
        return env
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ]
    return next((c for c in candidates if Path(c).exists()), None)


# 指定 Chromium 可执行文件路径；None = 用 patchright 内置 chromium
LOCAL_CHROME_PATH = _find_chrome()
LOCAL_CHROME_HEADLESS = os.environ.get("SAU_HEADLESS", "1") != "0"
DEBUG_MODE = os.environ.get("SAU_DEBUG", "1") != "0"

# 可选代理（YouTube 等平台在部分网络需要），如 "http://127.0.0.1:7890"
YT_PROXY = os.environ.get("YT_PROXY") or None
