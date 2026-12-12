from pathlib import Path

from conf import BASE_DIR

# [本地 fork 补丁] 原写法 `mkdir(exist_ok=True)` 在 WorkBuddy 沙箱的 sitecustomize shim 下
# 会抛 PermissionError(EEXIST) —— shim 即使在 exist_ok=True 时仍做存在性检查并 raise。
# 改为「先判断再创建」，对普通环境行为完全等价。
_cookies_dir = Path(BASE_DIR / "cookies")
if not _cookies_dir.exists():
    _cookies_dir.mkdir()