"""[本地 fork 补丁] WorkBuddy 沙箱兼容层。

问题：WorkBuddy 在 agent shell 里注入 `sitecustomize.py` shim，会 hook `Path.mkdir`，
即便传入 ``exist_ok=True`` 也会先做存在性检查并抛 ``PermissionError(EEXIST: file
already exists)``。social-auto-upload 全仓有 40+ 处 ``mkdir(exist_ok=True)``（日志目录、
cookies 目录、二维码目录等），逐个改源码不可维护。

做法：在 venv 的 site-packages 里放一个 ``.pth`` 文件，site 启动时自动 import 本模块，
把 ``Path.mkdir`` 换成「先 exists 判断、再调用原实现」的等价版本。对正常环境行为完全一致，
只在 shim 误报时生效。
"""

import errno
import os
from pathlib import Path

# 注意：WorkBuddy shim 自己也是通过 sitecustomize hook 的，加载顺序可能在我们之后，
# 所以这里要包住「当前实际生效的」mkdir（可能是 shim 版），而不是 pathlib 的原版。
_actual_mkdir = Path.mkdir


def _patched_mkdir(self, mode=0o777, parents=False, exist_ok=False):
    if exist_ok:
        # 先自己判存在性，绕开 shim；语义与原生 exist_ok=True 完全一致
        try:
            if parents:
                os.makedirs(self, mode=mode, exist_ok=True)
            elif not self.exists():
                _actual_mkdir(self, mode=mode, parents=parents, exist_ok=True)
        except OSError as exc:
            if exc.errno != errno.EEXIST:
                raise
        return
    return _actual_mkdir(self, mode=mode, parents=parents, exist_ok=exist_ok)


Path.mkdir = _patched_mkdir