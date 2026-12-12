# BGM 曲库

本仓库**不分发音频文件**——曲库里的曲子来自 Mixkit（免费商用、免署名，但许可禁止把音轨本身再分发）。
`sources.json` 登记了每首曲子的原始下载地址，`library.json` 是构建产物清单。

首次使用先下载并归一：

```bash
python3 pipeline/bgm/build_library.py          # 下载 → 剪前导静音 → 归一到 -18 LUFS → 写 library/<id>.mp3
python3 pipeline/bgm/build_library.py --check  # 只为体检（响度 / 体积）
```

想换成自己的曲子：编辑 `sources.json`（`id` / `source` / 风格），再跑一次 `build_library.py`。
**务必走这个脚本入库**：成片里 BGM 音量按实测 LUFS 自动反推，前提是每条都归一到 -18 LUFS。

目录约定：

- `bgm/library/<id>.mp3` —— 出片用的整轨（不入库 git）
- `bgm/preview/<id>.mp3` —— 审核页 45s 试听片段（不入库 git）
- `bgm/library.json` —— 页面与出片共同读取的清单
- `试听曲库.html` —— 本地试听页
