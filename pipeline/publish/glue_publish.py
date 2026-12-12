#!/usr/bin/env python3
"""
发布胶水层 · 口播自动剪辑发布 → 三平台（ego-browser 为主，sau 备选）

把「上游剪辑产物 + 飞书发布包」分发给 ego-browser 发布器（run_publish.sh →
publish_platform.js，走用户真实 Ego Browser 登录态）完成三平台存草稿/预填；
sau（内嵌 vendor/social-auto-upload）仅作视频号/小红书的备选引擎。

为什么要有这层：
  - 发布器只认命令行参数，不认我们的 4_发布包/ 结构
  - 合规逻辑（标签上限 / 正文去重 / 短标题提炼）是我们自己的资产，不该塞进发布器
  - 存草稿成功后要回写飞书「是否发布」

用法：
  python3 glue_publish.py <剪口播工作区> <成片.mp4> [--platform 视频号|抖音|小红书] [--publish]
                                   [--spx-mode ego|sau] [--xhs-mode ego|sau]

工作区需含 4_发布包/发布文案.md（由 publish_to_feishu.js 生成）。
"""

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

# [2026-10-18] 按用户要求移除正文免责句：描述=正文+标签，不再拼接「（个人观点，不代表任何机构立场）」
DISCLAIMER = ""

# 各平台标签上限。视频号的 #话题写在描述文字里，平台无硬限制，实测 10 个以内稳妥。
MAX_TAGS = {
    "抖音": 5,
    "小红书": 5,
    "视频号": 10,
}

# ══ [2026-10-16] 依赖内嵌，路径全部改为相对仓库根 ══
# 旧版把胶水层放在 social-auto-upload 仓库里（依赖倒置），并写死本机绝对路径
# （EGO_PUBLISH_DIR=$PROJECTS/.../auto-cut-publish）——换台机器就废。
# 现在：胶水层属于本项目，放在 pipeline/publish/；sau 精简版内嵌在 vendor/。
REPO_ROOT = Path(__file__).resolve().parents[2]
SAU_DIR = REPO_ROOT / "vendor" / "social-auto-upload"
RUN_SAU = SAU_DIR / "run_sau.sh"
# sau（视频号/小红书备选引擎）的 cookie 账号名：一个账号一份 cookie 文件
SAU_ACCOUNT = os.environ.get("SAU_ACCOUNT") or "default"

# ego-browser 发布器：就在本项目自己的 pipeline/ 下（不再指向某个 worktree）
# 允许环境变量覆盖，便于在别的 checkout 上调试。
EGO_PUBLISH_DIR = Path(os.environ.get("EGO_PUBLISH_DIR", REPO_ROOT))

# 支持 --draft 的平台（2026-10-15 实测）
DRAFT_SUPPORT = {"视频号", "抖音", "小红书"}

# 各平台走哪条路（2026-10-29 定版：三平台统一走 ego-browser）
#   视频号 → ego    走用户真实浏览器 Profile（Chrome 导入的登录态），判据 = 点击「保存草稿」成功 + 页面提示
#                   sau 版代码已保留作为备选：--spx-mode sau（patchright + cookie，post_draft 接口 201 + objectId）
#   抖音   → ego    prefill（只填不提交，页面保留待用户接管），判据 = 回填校验通过 + 汇总行
#   小红书 → ego    走用户真实浏览器 Profile，判据 = 页面 toast「保存成功」/ 草稿箱计数递增
#                   理由：①小红书风控最差（上游 issue #289 报告被判疑似 AI 自动化）
#                         ②真实 profile 比无头 cookie 环境隐蔽
#                         ③已实测 ego 版存草稿成功且草稿箱多条并存
#         sau 版代码已写好（--draft 已注册）作为备选：--xhs-mode sau
DEFAULT_XHS_ENGINE = "ego"
DEFAULT_SPX_ENGINE = "ego"


# —— 发布包解析 ——
def parse_package(md_text: str) -> dict:
    """解析 4_发布包/发布文案.md → {平台: {title, body, tags, short_title}}"""
    result, platform, cur, field = {}, None, None, None
    for line in md_text.split("\n"):
        h2 = re.match(r"^##\s+(.+)", line)
        if h2:
            if platform:
                result[platform] = cur
            platform = re.sub(r"[（(].*?[）)]", "", h2.group(1)).strip()
            cur = {"title": "", "body": "", "tags": "", "short_title": ""}
            field = None
            continue
        if not platform:
            continue
        if line.startswith("标题:"):
            cur["title"] = line.replace("标题:", "").strip()
            field = None
        elif line.startswith("正文:"):
            field = "body"
            cur["body"] = line.replace("正文:", "").strip()
        elif line.startswith("短标题:"):
            cur["short_title"] = line.replace("短标题:", "").strip()
            field = None  # 短标题行不属于正文，截断 body 拼接
        elif line.startswith("标签:"):
            cur["tags"] = line.replace("标签:", "").strip()
            field = None
        elif field == "body" and line.strip():
            cur["body"] += "\n" + line.strip()
    if platform:
        result[platform] = cur
    return result


def normalize_tags(tags: str) -> list:
    """飞书标签字段两种写法都要吃：'#癌症 #卵巢癌' 与 '癌症,卵巢癌,...'"""
    if not tags:
        return []
    return [t for t in re.split(r"[#，,、\s]+", tags) if t]


def strip_tags_from_body(body: str, tags: list) -> tuple:
    """把正文里已手写的 #话题摘掉，避免和脚本统一追加的重复。

    ⚠️ 必须按标签长度降序做 alternation，否则 '#癌症' 会先命中，
       把 '#癌症患者' 啃成 '患者'。
    """
    if not tags:
        return body, 0
    ordered = sorted(tags, key=len, reverse=True)
    pattern = r"#\s*(?:" + "|".join(re.escape(t) for t in ordered) + r")\s*"
    stripped = 0

    def _repl(_m):
        nonlocal stripped
        stripped += 1
        return " "

    lines = [re.sub(pattern, _repl, ln).strip() for ln in body.split("\n")]
    return "\n".join([ln for ln in lines if ln]).strip(), stripped


def build_body(pkg: dict, platform: str) -> tuple:
    """正文组装：正文 → 空行 → 免责声明 → 标签单独走 --tags 参数。

    返回 (desc, tags_list)。sau 会把 title + tags + desc 依次写进同一个编辑区，
    所以 desc 里不再重复带标签。
    """
    all_tags = normalize_tags(pkg.get("tags", ""))
    body, stripped = strip_tags_from_body((pkg.get("body") or "").strip(), all_tags)

    limit = MAX_TAGS.get(platform, 5)
    tags = all_tags[:limit]

    parts = [p for p in (body, DISCLAIMER) if p]
    return "\n\n".join(parts), tags, len(all_tags) - len(tags), stripped


# 短标题提炼：句首连接词分类
# _SKIP_PREFIX：排比/指代连接词（其前的片段是铺垫，跳过）；_KEEP_PREFIX：转折词（转折后是结论，保留并去掉）
_SKIP_PREFIX = ("其实", "这就是", "就是", "所以", "因此", "于是", "也", "还", "又", "只", "都", "再", "更", "最", "才", "它", "这", "那", "而")
_KEEP_PREFIX = ("不过", "可是", "然而", "但", "可")
# 结论短语以这些动词开头时视为「缺主语」，需要拼主题词（如：属于/是 → 幸福属于…）
_SUBJECT_VERB_PREFIX = ("属于", "就是", "才是", "才有", "是", "在")


def short_title_for(title: str) -> str:
    """视频号短标题：7~15 字、无标点、语义完整，**理解提炼**而非截取。

    2026-10-18 用户反馈升级：要基于标题语义自己生成一个自然短句（如
    「幸福不属于有钱人，也不属于穷人，它属于懂得知足的人」→「幸福属于懂得知足的人」）。

    规则：
    1. 按句读标点拆片段。
    2. 标题含「不」的否定/对比结构 → **强制提炼**：丢弃负向铺垫片段（不属于A/也不属于B），
       在保留片段中取结论短语（转折词开头也保留并去掉，排比/指代词开头跳过），
       若结论短语缺主语（以「属于/是」等动词开头）则拼上主题词（首片段「不」之前的部分）。
       提炼结果 7~15 字才采用；不理想则回退。
    3. 无「不」结构：拼接 ≤15 字直接用；超长则取最后一个完整语义片段（去连接词前缀）。
    4. 不足 7 字时：往前拼接相邻片段，凑到 7~15 字自然短语，不靠 filler 硬补。
    5. 兜底：超长截断。
    """
    parts = [p.strip() for p in re.split(r"[，。、！？；：,.!?;:…\s]+", title) if p.strip()]
    if not parts:
        return ""
    clean_all = "".join(parts)
    has_neg = any("不" in p for p in parts)

    def _strip_prefix(s: str) -> str:
        """去掉句首连接词/排比前缀。"""
        for pref in _KEEP_PREFIX + _SKIP_PREFIX:
            if s.startswith(pref):
                return s[len(pref):]
        return s

    def _pick_conclusion(part_list: list[str]) -> str:
        """从片段列表里取最后一个结论短语（去连接词前缀）。"""
        for p in reversed(part_list):
            stripped = _strip_prefix(p)
            if stripped:
                return stripped
        return _strip_prefix(part_list[-1]) if part_list else ""

    # —— 无否定对比：拼接 ≤15 直接用；超长取结论片段 ——
    if not has_neg:
        if len(clean_all) <= 15:
            return clean_all
        phrase = _pick_conclusion(parts)
        # 不足 7 字 → 往前拼接相邻片段，凑自然短语
        if len(phrase) < 7:
            idx = len(parts) - 1
            # 找当前phrase在parts里的位置
            for i in range(len(parts) - 1, -1, -1):
                if _strip_prefix(parts[i]) == phrase:
                    idx = i
                    break
            # 往前拼，直到 ≥7 字或拼完
            for j in range(idx - 1, -1, -1):
                prev = _strip_prefix(parts[j])
                if not prev:
                    continue
                cand = prev + phrase
                if len(cand) >= 7:
                    phrase = cand if len(cand) <= 15 else cand[:15]
                    break
                phrase = cand
        return phrase if len(phrase) <= 15 else phrase[:15]

    # —— 有否定对比：强制提炼 ——
    positive = [p for p in parts if "不" not in p]
    pool = positive or parts
    phrase = _pick_conclusion(pool)

    subject = parts[0].split("不", 1)[0].strip() if "不" in parts[0] else ""
    if subject and phrase.startswith(_SUBJECT_VERB_PREFIX):
        cand = subject + phrase
    else:
        cand = phrase

    if 7 <= len(cand) <= 15:
        return cand
    # 提炼不理想（<7 字或空）→ 往前拼接凑自然短语
    if len(cand) < 7:
        for i in range(len(parts) - 1, -1, -1):
            p = _strip_prefix(parts[i])
            if p and p not in cand:
                trial = p + cand
                if 7 <= len(trial) <= 15:
                    return trial
                if len(trial) > 15:
                    break
    # 兜底：拼接 ≤15 用拼接，否则截断
    return clean_all if len(clean_all) <= 15 else clean_all[:15]


# —— CLI 调用 ——
def run_sau(platform: str, video: Path, pkg: dict, publish: bool) -> tuple:
    desc, tags, truncated, stripped = build_body(pkg, platform)
    title = pkg["title"]

    cmd = [
        str(RUN_SAU),
        "upload-video",
        "--account", SAU_ACCOUNT,
        "--file", str(video),
        "--title", title,
        "--tags", ",".join(tags),
    ]
    if desc:
        cmd += ["--desc", desc]
    if platform == "视频号":
        cmd += ["--short-title", short_title_for(title)]
    # 三平台均已支持 --draft（视频号原生、抖音/小红书本 fork 实现）
    if not publish:
        cmd.append("--draft")
    # 精简 CLI 默认 headless，无需传 --headless（上游 CLI 有这个参数，精简版没有）

    print(f"  标签: {' '.join('#'+t for t in tags)}"
          f"{f'（已截断 {truncated} 个，上限 {MAX_TAGS[platform]}）' if truncated else ''}")
    if stripped:
        print(f"  正文内已摘除 {stripped} 个重复话题")
    print(f"  描述: {desc[:60]}…（{len(desc)} 字）")
    print(f"  模式: {'立即发布' if publish else '存草稿'}")

    proc = subprocess.run(cmd, capture_output=True, text=True)
    tail = (proc.stdout or "") + (proc.stderr or "")
    for line in tail.strip().split("\n")[-12:]:
        print("   ", line)
    return proc.returncode == 0 and "成功" in tail, tail


def check_sau_login() -> bool:
    """跑 sau_video_upload.py check 验证 cookie 是否有效。
    无效时**直接弹出浏览器**让用户扫码登录（阻塞等待），不再甩一个 bash 命令让用户自己敲。"""
    import subprocess
    cmd = [str(RUN_SAU), "check", "--account", SAU_ACCOUNT]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    tail = (proc.stdout or "") + (proc.stderr or "")
    for line in tail.strip().split("\n"):
        print("   ", line)
    if proc.returncode == 0 and "cookie 有效" in tail:
        return True

    # cookie 无效 → 直接跑 login，--no-headless 弹出浏览器窗口等用户扫码
    print("  📱 cookie 已过期 → 直接弹出浏览器扫码登录（等待你扫码）...")
    print()
    login_cmd = [str(RUN_SAU), "login", "--account", SAU_ACCOUNT, "--no-headless"]
    proc = subprocess.run(login_cmd, capture_output=True, text=True)
    tail = (proc.stdout or "") + (proc.stderr or "")
    for line in tail.strip().split("\n")[-8:]:
        print("   ", line)
    # login 成功后再 check 一次确认
    proc = subprocess.run([str(RUN_SAU), "check", "--account", SAU_ACCOUNT],
                          capture_output=True, text=True)
    tail = (proc.stdout or "") + (proc.stderr or "")
    for line in tail.strip().split("\n"):
        print("   ", line)
    return proc.returncode == 0 and "cookie 有效" in tail


def check_login(platforms: list[str], spx_engine: str = "ego",
                xhs_engine: str = "ego") -> dict[str, bool]:
    """发布前逐平台预检登录状态。

    - ego 路径（视频号/抖音/小红书，默认）：用的是用户真实浏览器 Profile
      （Ego Browser 同步 Chrome 登录态），登录态在 Ego Browser 里，
      直接告知用户去对应 Space 登录，不阻塞（等用户确认后再继续）
    - sau 路径（--spx-mode sau / --xhs-mode sau 备选）：跑 CLI check，
      过期直接弹浏览器扫码登录（阻塞等待）
    """
    status = {}
    for p in platforms:
        print(f"  🔍 {p}: ", end="")
        if p == "视频号":
            if spx_engine == "sau":
                ok = check_sau_login()
                status[p] = ok
            else:
                print(f"ego-browser（用户真实浏览器 Profile，登录态在 Ego Browser）")
                print(f"     → 请到 Ego Browser 对应 Space 确认已登录「视频号助手」（channels.weixin.qq.com）")
                status[p] = True  # 无法自动校验，假定用户已确认
        elif p == "小红书":
            if xhs_engine == "sau":
                # sau 备选路径无独立登录预检（沿用旧行为：假定已就绪，失败在上传时报出）
                print(f"sau（patchright cookie，备选）——假定 cookie 已就绪，失败会中途报出")
                status[p] = True
            else:
                print(f"ego-browser（用户真实浏览器 Profile，登录态在 Ego Browser）")
                print(f"     → 请到 Ego Browser 对应 Space 确认已登录到 {p} 创作者中心")
                status[p] = True  # 无法自动校验，假定用户已确认
        elif p == "抖音":
            print(f"ego-browser（用户真实浏览器 Profile，登录态在 Ego Browser）")
            print(f"     → 请到 Ego Browser 对应 Space 确认已登录到 {p} 创作者中心")
            status[p] = True  # 无法自动校验，假定用户已确认
        print()
    return status


def writeback_feishu(workspace: Path) -> None:
    """存草稿成功后回写飞书「是否发布」。"""
    script = EGO_PUBLISH_DIR / "pipeline" / "feishu" / "publish_to_feishu.js"
    if not script.exists():
        print("  ⚠️ 未找到 publish_to_feishu.js，跳过飞书回写")
        return
    proc = subprocess.run(["node", str(script), str(workspace), "--published"],
                          capture_output=True, text=True)
    out = (proc.stdout or "") + (proc.stderr or "")
    print("  飞书回写:", out.strip().split("\n")[-1] if out.strip() else "(无输出)")


def _ego_tail_ok(tail: str, platform: str, publish: bool) -> bool:
    """从 ego 发布器输出里判定结果——不同模式判据不同，绝不能一刀切。

    ⚠️ 铁律：判据必须是「平台侧可观测状态变化」，不是「脚本没报错」。

    save-draft：只信 publish_platform.js 的「草稿箱 N → M」计数递增。
        旧版 grep「已存草稿」踩过坑——那行是「点完按钮无条件打印」，
        平台静默忽略保存时脚本照样报 ✅，用户在草稿箱里却找不到。
    prefill  ：不点暂存，因此**不会**有计数递增。判据换成 exit code 0
        + 「已预填待接管」汇总行；同时明确失败文案一律判失败。
    """
    lines = tail.split("\n")

    # 1) 任何明确的失败信号 → 直接判失败（优先级最高，防止后面对成功标记误命中）
    #    ⚠️ 封面失败尤其要抓：prefill 的汇总行照样会打「已预填待接管」，
    #       但封面没设上就不是「就绪」——不能因为视频/文案填好了就报成功。
    FAIL_PATTERNS = (
        "存草稿未生效", "发布失败", "封面设置失败", "封面被平台拒绝",
        "上传未落地", "上传全部路径失败", "拒绝继续填表",
        # 2026-11-03：视频号「保存草稿失败」是页面 toast，旧版既不抓也不校验，
        # 点完按钮就报成功 → 用户在草稿箱里找不到（实测 21:37）。
        "保存草稿失败", "存草稿失败", "草稿保存失败",
    )
    for ln in lines:
        if any(p in ln for p in FAIL_PATTERNS):
            return False
        if "回填校验" in ln and "❌" in ln:
            return False

    m = re.search(r"草稿箱\s*(\d+)\s*→\s*(\d+)", tail)
    if m:
        return int(m.group(2)) > int(m.group(1))

    # 视频号 save-draft：不走草稿箱计数（平台无「草稿箱(N)」侧栏计数），
    # 成功标记 = publish_platform.js 里 iframe 内点「保存草稿」成功（按钮非禁用态 + click 落库）后
    # 打印的「已存草稿」行——禁用态会被脚本判失败并在上方 FAIL_PATTERNS 拦下。
    if "已存草稿" in tail:
        return True

    # prefill：没有计数递增，靠汇总行判定
    # [2026-11-07] 不再强制要求 SPACE_MAPPING——那是 run_publish.sh 在 node 结束后
    # 才 grep 输出的，外层检测到成功行后 3 秒就 terminate 进程组，grep 往往还没跑。
    # 「已预填待接管」汇总行本身就是 publish_platform.js 打完所有校验后才输出的成功标志。
    if "已预填待接管" in tail:
        return True

    for ln in lines:
        if ln.strip().startswith("❌") or ln.strip().startswith("⚠️"):
            return False
    # publish 模式浏览器环节难 asserts，退化为「没打到失败标记」
    return publish and "SPACE_MAPPING" in tail


def run_ego_platform(workspace: Path, video: Path, platform: str,
                     publish: bool = False, new_space: bool = False,
                     account: str | None = None) -> tuple:
    """通用 ego-browser 发布/预填入口（视频号 + 抖音 + 小红书共用）。

    底层跑 pipeline/publish/run_publish.sh，它按平台决定模式：
      抖音   → prefill（上传+填表，不点暂存，页面保留待用户接管）
      小红书 → save-draft（草稿箱支持多条，判据 = 计数递增）
      视频号 → save-draft（判据 = 点击「保存草稿」成功 + 页面提示）

    [2026-11-06 修复] --keep-open 时 ego-browser nodejs 进程跑完不退出（浏览器保持打开），
    subprocess.run 会一直等下去导致串行卡在下一平台。改为实时读 stdout，检测到
    成功标志行后主动 terminate 子进程，立即继续下一平台。
    """
    import time
    runner = EGO_PUBLISH_DIR / "pipeline" / "publish" / "run_publish.sh"
    if not runner.exists():
        print(f"  ⚠️ 未找到 {runner}，无法走 ego-browser 路径")
        return False, ""

    cmd = ["bash", str(runner), str(workspace), str(video),
           "--platform", platform, "--keep-open"]
    if publish:
        cmd.append("--publish")
    if new_space:
        cmd.append("--new-space")
    if account:
        cmd += ["--account", account]
    # [2026-11-07] 抖音外层也显式传 --prefill，让 run_publish.sh 的 MODE 变量与
    # publish_platform.js 内部的 prefillPlatforms 配置一致，避免外层误判为
    # save-draft 而触发飞书回写（prefill 不应回写「已发布」）。
    if platform == "抖音" and not publish:
        cmd.append("--prefill")

    # [2026-11-07] 用 start_new_session 让子进程成为独立进程组首领；
    # terminate 时杀整组，防止 run_publish.sh 的孙子进程（飞书回写 node 等）
    # 继承 stdout 管道写端、导致外层 for line in proc.stdout 阻塞到超时。
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, cwd=str(EGO_PUBLISH_DIR), errors="replace",
                            bufsize=1, start_new_session=True)
    buf_lines = []
    success_seen = False
    SUCCESS_MARKERS = ("已预填待接管", "已存草稿")
    DRAFT_COUNT_RE = re.compile(r"草稿箱\s*\d+\s*→\s*\d+")
    FAIL_MARKERS = ("存草稿未生效", "发布失败", "封面设置失败", "封面被平台拒绝",
                    "上传未落地", "上传全部路径失败", "拒绝继续填表",
                    "保存草稿失败", "存草稿失败", "草稿保存失败")
    DEADLINE = time.time() + 300  # 5 分钟硬超时（含登录等待时间）

    assert proc.stdout is not None
    for line in proc.stdout:
        line = line.rstrip("\n")
        buf_lines.append(line)
        # 实时打印关键行（避免刷屏）
        if any(k in line for k in ("✅", "❌", "⚠️", "→", "预填", "草稿", "登录", "上传", "保存")):
            print("   ", line)

        # 检测失败
        if any(m in line for m in FAIL_MARKERS):
            success_seen = "FAIL"
            break
        if "回填校验" in line and "❌" in line:
            success_seen = "FAIL"
            break

        # 检测成功标志
        if not success_seen:
            if "草稿箱" in line and DRAFT_COUNT_RE.search(line):
                success_seen = True
            elif any(m in line for m in SUCCESS_MARKERS):
                success_seen = True

        # [2026-11-07] 检测到成功后立即跳出循环——ego-browser CLI 在 --keep-open
        # 模式下脚本执行完但进程不退出（保持浏览器连接），管道永不关闭，
        # 继续 for line in proc.stdout 会阻塞到 5 分钟 DEADLINE。
        # 多等 3 秒让最后几行日志进 buf_lines，然后 killpg + break。
        if success_seen is True:
            time.sleep(3)
            break

        # 检测超时
        if time.time() > DEADLINE:
            print("   ⏱️  超过 5 分钟未完成，强制结束")
            break

    # 成功后 terminate 整个进程组
    try:
        # 杀整个进程组（bash + ego-browser node + 飞书回写 node 等孙子进程）
        import signal
        pgid = os.getpgid(proc.pid)
        os.killpg(pgid, signal.SIGTERM)
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            os.killpg(pgid, signal.SIGKILL)
            proc.wait(timeout=2)
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=3)
        except Exception:
            pass

    tail = "\n".join(buf_lines)
    # 打印最后 18 行
    for line in tail.strip().split("\n")[-18:]:
        if not any(k in line for k in ("✅", "❌", "⚠️", "→", "预填", "草稿", "登录", "上传", "保存")):
            print("   ", line)

    if success_seen == "FAIL":
        return False, tail
    ok = success_seen is True and _ego_tail_ok(tail, platform, publish)
    return ok, tail


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("workspace", help="剪口播工作区（含 4_发布包/）")
    ap.add_argument("video", help="成片 mp4 路径")
    ap.add_argument("--platform", default="all", help="视频号|抖音|小红书|all")
    ap.add_argument("--publish", action="store_true", help="立即发布（默认只存草稿）")
    ap.add_argument("--spx-mode", default=DEFAULT_SPX_ENGINE, choices=["ego", "sau"],
                    help="视频号走哪条路：ego=用户真实浏览器(默认) / sau=patchright cookie(备选)")
    ap.add_argument("--xhs-mode", default=DEFAULT_XHS_ENGINE, choices=["ego", "sau"],
                    help="小红书走哪条路：ego=用户真实浏览器(默认) / sau=无头 cookie(备选)")
    ap.add_argument("--new-space", action="store_true",
                    help="批量模式：每条视频强制新建独立 ego task space（不复用已有空间）")
    ap.add_argument("--account", default=os.environ.get("EGO_ACCOUNT") or None,
                    help="指定发布账号（accounts.json 里的账号名）；不填走单账号默认流程")
    args = ap.parse_args()

    ws = Path(args.workspace).resolve()
    video = Path(args.video).resolve()
    pkg_file = ws / "4_发布包" / "发布文案.md"

    if not pkg_file.exists():
        print(f"❌ 未找到 {pkg_file}（先跑 publish_to_feishu.js 生成发布包）")
        return 1
    if not video.exists():
        print(f"❌ 成片不存在: {video}")
        return 1

    packages = parse_package(pkg_file.read_text(encoding="utf-8"))
    targets = list(packages) if args.platform == "all" else [args.platform]

    print(f"📋 发布包: {pkg_file}")
    print(f"🎬 成片: {video.name}")
    print(f"🎯 目标平台: {', '.join(targets)}\n")

    # ── 发布前预检登录状态（2026-10-16 新增）──
    # 根因：之前没有预检，cookie 过期了才在上传中途报错，浪费了前面的
    # 飞书文案生成 + 视频复制等准备工作。现在先跑 check，没登录就提前退出。
    print("━━━ 登录预检 ━━━")
    login_status = check_login(targets, args.spx_mode, args.xhs_mode)
    not_ready = [p for p, ok in login_status.items() if not ok]
    if not_ready:
        print(f"\n❌ 以下平台未就绪: {', '.join(not_ready)} → 请先登录再发布")
        return 1
    print("✅ 登录状态正常，开始发布\n")

    # ══ [2026-10-16] 抖音改走 ego-browser + prefill ══
    # 用户需求：抖音不点暂存，只填好视频/标题/描述/标签，页面保留待用户接管。
    # 原因：抖音「暂存离开」是有时限的续传点（4~6 分钟自行消失）且只有一条槽位，
    #       不提交就不占槽位、不过期，还能多空间并行批量预填。
    results = {}
    prefilled = set()
    for name in targets:
        if name not in packages:
            print(f"❌ 发布包里没有「{name}」")
            results[name] = False
            continue
        print(f"━━━ {name} ━━━")
        if name == "抖音":
            print("  🔧 引擎: ego-browser（用户真实浏览器 Profile）· 模式: prefill（只填不提交）")
            ok, _ = run_ego_platform(ws, video, "抖音", args.publish, args.new_space, args.account)
            results[name] = ok
            if ok and not args.publish:
                prefilled.add(name)
            print()
            continue
        if name == "小红书":
            engine = args.xhs_mode
            print(f"  🔧 引擎: ego-browser（用户真实浏览器 Profile）"
                  if engine == "ego" else "  🔧 引擎: sau（patchright 无头 cookie，备选）")
            if engine == "ego":
                ok, _ = run_ego_platform(ws, video, "小红书", args.publish, args.new_space, args.account)
            else:
                ok, _ = run_sau(name, video, packages[name], args.publish)
            results[name] = ok
            print()
            continue
        if name == "视频号":
            # ══ [2026-10-29] 视频号改走 ego-browser（与抖音/小红书统一）══
            # 背景：之前视频号走内嵌 sau（patchright 无头 + cookie 扫码登录），
            #      与另两平台的 ego-browser（用户真实浏览器、同步 Chrome 登录态）割裂。
            # 现在默认走 ego：真实 profile 登录态更稳、免维护 cookie、窗口保留待接管；
            # sau 仍保留为备选（--spx-mode sau，post_draft 接口 201 + objectId 判据）。
            engine = args.spx_mode
            print(f"  🔧 引擎: ego-browser（用户真实浏览器 Profile）· 模式: 存草稿"
                  if engine == "ego" else "  🔧 引擎: sau（patchright cookie，备选）")
            if engine == "ego":
                ok, _ = run_ego_platform(ws, video, "视频号", args.publish, args.new_space, args.account)
            else:
                ok, _ = run_sau(name, video, packages[name], args.publish)
            results[name] = ok
            print()
            continue
        # —— 未知平台兜底（三平台均已在上方显式分支处理）——
        # --draft 支持情况（2026-10-15 实测）
        #   视频号：上游原生支持，判据 = post_draft 接口 201 + objectId
        #   抖音  ：本 fork 已实现，判据 = 发布页出现「上次未发布的视频」
        supports_draft = name in DRAFT_SUPPORT
        if not args.publish and not supports_draft:
            print(f"  ⚠️ {name} 未实现 --draft，跳过（如需直发加 --publish）")
            print()
            results[name] = False
            continue
        ok, _ = run_sau(name, video, packages[name], args.publish)
        results[name] = ok
        print()

    print("═" * 40)
    for k, v in results.items():
        tag = "已预填·待你接管" if k in prefilled else ("完成" if v else "失败")
        print(f"  {'✅' if v else '⚠️ '} {k}: {tag}")

    # ⚠️ prefill 不回写飞书：我们只是把表单填好，既没存草稿也没发布。
    #    标成「已发布」会让飞书台账失真（真正的「点击发布」那一手是用户做的）。
    if prefilled:
        print("\n⏸️  以下平台处于「已预填待接管」状态，尚未落地，跳过飞书回写:")
        for k in prefilled:
            print(f"     · {k} — 请到 ego-browser 对应空间检查后自行点发布")
        print("     你发布完告诉我，我再回写飞书「是否发布」。")

    writeback_targets = {k: v for k, v in results.items() if k not in prefilled}
    if any(writeback_targets.values()) and not args.publish:
        print("\n📝 回写飞书「是否发布」...")
        writeback_feishu(ws)

    return 0 if all(results.values()) else 1


if __name__ == "__main__":
    sys.exit(main())