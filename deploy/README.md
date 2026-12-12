# deploy/ —— 手机审核服务（可选）

一套自托管的移动端审核服务：上传原片 → 手机上逐行审字幕 / 断句 → 换 BGM / 选封面标题 → 点「出片」→ 成片复检 → 点「发布」。路径 B（Concat 全自动）的下游就是它，但**不部署也能用**：打包出来的审核包在本机打开一样能审。

```
deploy/server/app.js            审核服务（零依赖原生 http）
deploy/server/public/index.html 移动端审核页（手机上打开）
deploy/koubo-review.service     systemd 单元
deploy/ship.sh                  一键部署（预检 → 备份 → 上传 → 校验 → 重启 → 冒烟）
```

## 前置

| 项 | 说明 |
|---|---|
| 服务器 | 一台能跑 systemd 的 Linux（1C1G 够用），nginx 反代到 `127.0.0.1:8793` |
| SSH 别名 | 本机 `~/.ssh/config` 里配一个别名（默认 `koubo-server`，可用 `REMOTE=` 改） |
| admin token | `~/.koubo/koubo_admin_token`（与服务器 `/opt/koubo-review/admin_token` 同一串） |
| 重启权限 | 服务器上允许免密 `systemctl restart koubo-review.service`，否则只能传文件、跑的还是旧进程 |

## 一条命令

```bash
./ship.sh                  # 预检 → 备份 → 上传 → 校验 → 重启 → 冒烟
./ship.sh --check          # 只跑冒烟，不动文件
./ship.sh --no-restart     # 只传文件
./ship.sh --job <jobId>    # 指定冒烟用的任务，默认取 index 里最新未完成的
```

退出码：`0` 全通过 / `1` 预检或上传失败 / `2` 冒烟失败（已自动回滚到上一份）。

## 算法单源（勿回退）

`compute_keeps.js` **不存副本、不进版本控制**（`deploy/server/public/.gitignore`）。每次 `ship.sh` 从管线版 `../transcribe/scripts/lib/compute_keeps.js` 物化到 `public/` 再上传，日志打印算法 sha 前 12 位。所以**改算法只改管线那份**，下次部署自动带上。

## 冒烟验什么

不是只看 `/healthz`——那最会骗人：

- `/healthz` 返回 `ok`
- 根路径与错 token 都返回 `404`（不暴露"存在但无权"）
- 审核页字节数**等于本地 `index.html`**（不等说明 `PUBLIC_DIR` 配错）
- `audio.mp3` 带 `Range: bytes=0-1023` 必须返回 **`206`**（nginx 反代吞 `Range` 会让 iOS 拖不动进度条）
- `final.mp3`（成片复检音源）同样要求 `Range → 206`
- 预检拦：`app.js` 语法、`PUBLIC_DIR` 默认值、管线版算法是否存在

## 回滚

每次部署前把上一版拷到 `/opt/koubo-review/server/.rollback/<时间戳>/`（保留最近 5 份）。冒烟失败自动回滚并重启；手工：

```bash
ssh koubo-server 'cp -a /opt/koubo-review/server/.rollback/<ts>/app.js /opt/koubo-review/server/app.js'
ssh koubo-server 'sudo systemctl restart koubo-review.service'
```

## 老审核包原地补字幕分行

分行改造之前发出的审核链接，`bundle.initial.subtitleCues` 只有 `{start,end,text}`、没有 `wordIdxs`，新页面会把「成片字幕 · 分行」区藏起来。不用重新打包、不用换链接：

```bash
node "$SKILL/pipeline/review/patch_review_bundle.js" --job <jobId> --dry-run   # 先看计划
node "$SKILL/pipeline/review/patch_review_bundle.js" --job <jobId>             # 执行
cd "$SKILL/deploy" && ./ship.sh                                                # 再部署页面
```

它会在工作区按 `KOUBO_SUB_BASIS=review` 重导一次字幕（几秒，不重跑转录），远端先备份 `bundle.json` / `review_state.json`，只给 `bundle.initial` 补分行字段，其余（keeps、删除集、封面、BGM）一律不动，用户已改过的一律保留。
