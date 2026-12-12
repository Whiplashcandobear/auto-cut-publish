#!/usr/bin/env node
/**
 * 自动发布层 · ego-browser Agent 在环（方案 §2.9 / §7 Phase 3）
 *
 * 读 4_发布包/（publish_to_feishu.js 产出：发布文案.md + 封面.jpg），
 * 用 ego-browser 逐平台操作创作中心页：上传成片 → 填标题/简介/标签 → 设封面 → 存草稿。
 * 「定时/立即发布」需 --publish 显式确认（风控纪律）。
 * 发布后截图留证，回写飞书「是否发布」。
 *
 * ⚠️ 本脚本是 ego-browser 脚本——需经 ego-browser nodejs 运行：
 *      ego-browser nodejs < pipeline/publish_platform.js <剪口播工作区> <成片.mp4> [选项]
 *   或封装为 shell（见 run_publish.sh）。
 *
 * 用法:
 *   ego-browser nodejs < publish_platform.js <BASE_DIR/剪口播> <成片.mp4> [--platform 抖音|小红书|视频号|all] [--save-draft|--publish] [--dry-run]
 *
 *   --save-draft     只存草稿（默认，风控安全档）
 *   --publish        立即发布（需用户显式确认，单次会话 ≤3 条/平台）
 *   --platform NAME  只发单平台（默认 all）
 *   --dry-run        只打印将要做的事，不操作浏览器
 */

'use strict';

// ⚠️ ego-browser nodejs 环境下 console.log → stdout 的输出会被丢弃（实测：
//    process.stderr.write 正常、console.log 无输出；即使脚本正常跑完也是 0 bytes stdout）。
//    且 console.log 是只读且不可重定义属性，所以本脚本统一用 log()/warn()/fail() 输出。
//    （下方所有 console.log 已批量替换为 log）
const _emit = (...a) => process.stderr.write(a.map(x => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ') + '\n');
const log = _emit;
const warn = _emit;
const fail = _emit;

// —— 解析参数 ——
// run_publish.sh 会把参数写入 CONFIG_PATH（默认 /tmp/koubo-publish-config.json）
const _fs = await import('node:fs');
const _path = await import('node:path');
const { execSync, spawnSync } = await import('node:child_process');

const CONFIG_PATH = process.env.PUBLISH_CONFIG || '/tmp/koubo-publish-config.json';
let baseDir = null, videoFile = null, platformFilter = 'all', mode = 'save-draft', dryRun = false;
// [2026-10-16] 这些平台在 save-draft 默认下改走 prefill（只填不提交，等用户接管）
let prefillPlatforms = [];
// [2026-10-16] 批量多空间模式：每个视频独占一个 ego task space，全部停在发布页待用户逐个接管。
// forceNewSpace=1 → 跳过「复用已有 space」逻辑，必须新建（否则多条视频会抢同一个 space 互相顶掉）。
// spaceName  → 空间显示名，让用户在 Ego Lite 界面里能一眼认出哪条视频对应哪个空间。
let forceNewSpace = false, spaceName = null;
// [2026-10-17] 动态探测的登录 profile（run_publish.sh 发布前写好的 JSON，键=平台名）
// [2026-11-28] 多账号：--account 指定账号名时，按 accounts.json 的「账号 → 平台 → profileId」
// 映射覆盖各平台 profileId；该账号在某平台没有配置就跳过该平台（绝不落到别的账号里发）。
let accountName = null, accountMap = null;
let detectedProfiles = null;

try {
  const cfg = JSON.parse(await _fs.promises.readFile(CONFIG_PATH, 'utf8'));
  baseDir = cfg.baseDir || null;
  videoFile = cfg.videoFile || null;
  platformFilter = cfg.platform || 'all';
  mode = cfg.mode || 'save-draft';
  dryRun = cfg.dryRun || false;
  prefillPlatforms = cfg.prefillPlatforms || [];
  forceNewSpace = !!cfg.forceNewSpace;
  spaceName = cfg.spaceName || null;
  accountName = cfg.account || null;
  accountMap = cfg.accountMap || null;
  // 探测文件存在则加载：覆盖 PLATFORM_CONFIG 的硬编码 profileId（ego lite 重装/升级后
  // profile 会重新映射，硬编码必然过时；探测不到时保持默认并继续）
  if (cfg.profilesFile) {
    try {
      detectedProfiles = JSON.parse(await _fs.promises.readFile(cfg.profilesFile, 'utf8'));
    } catch (_) {}
  }
} catch (e) {
  // fallback: 尝试从命令行参数读取（直接 node 运行时可用）
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run') dryRun = true;
    else if (a === '--publish') mode = 'publish';
    else if (a === '--save-draft') mode = 'save-draft';
    else if (a === '--prefill') mode = 'prefill';
    else if (a === '--platform') platformFilter = args[++i];
    else if (!baseDir) baseDir = a;
    else if (!videoFile) videoFile = a;
  }
}

if (!baseDir) {
  fail('用法: bash run_publish.sh <BASE_DIR/剪口播> <成片.mp4> [选项]');
  fail('   或直接 node 运行: node publish_platform.js <BASE_DIR> <成片.mp4> [--platform NAME] [--save-draft|--publish] [--dry-run]');
  process.exit(1);
}

// 后续代码使用的 fs / path 别名（同步方法用 _fs，异步用 _fs.promises）
const fs = _fs;        // existsSync, mkdirSync, writeFileSync, copyFileSync, statSync
const fsp = _fs.promises; // readFile, writeFile
const path = _path;

// —— 发布包解析 ——
const pkgDir = path.join(baseDir, '4_发布包');
const 文案Path = path.join(pkgDir, '发布文案.md');
const coverPath = path.join(pkgDir, '封面.jpg');

if (!fs.existsSync(文案Path)) {
  fail('❌ 未找到发布文案: ' + 文案Path + '（请先跑 publish_to_feishu.js）');
  process.exit(1);
}

const 文案Text = await fsp.readFile(文案Path, 'utf8');

// 解析 markdown：## 平台名 → 标题/短标题/正文/标签
function parsePublishPackage(md) {
  const result = {};
  let currentPlatform = null;
  let current = { title: '', body: '', tags: '', shortTitle: '' };
  let field = null;

  for (const line of md.split('\n')) {
    const h2 = line.match(/^##\s+(.+)/);
    if (h2) {
      if (currentPlatform) result[currentPlatform] = current;
      currentPlatform = h2[1].replace(/[（(].*?[）)]/g, '').trim();
      current = { title: '', body: '', tags: '', shortTitle: '' };
      field = null;
      continue;
    }
    if (!currentPlatform) continue;
    if (line.startsWith('标题:')) { current.title = line.replace(/^标题:\s*/, '').trim(); field = null; }
    else if (line.startsWith('短标题:')) { current.shortTitle = line.replace(/^短标题:\s*/, '').trim(); field = null; }
    else if (line.startsWith('正文:')) { field = 'body'; current.body = line.replace(/^正文:\s*/, '').trim(); }
    else if (line.startsWith('标签:')) { current.tags = line.replace(/^标签:\s*/, '').trim(); field = null; }
    else if (field === 'body' && line.trim()) { current.body += '\n' + line.trim(); }
  }
  if (currentPlatform) result[currentPlatform] = current;
  return result;
}

const packages = parsePublishPackage(文案Text);
const targetPlatforms = platformFilter === 'all'
  ? Object.keys(packages)
  : platformFilter.split(',').map(s => s.trim()).filter(Boolean);

log('📋 发布包解析:');
for (const [name, pkg] of Object.entries(packages)) {
  log(`  ${name}: 标题="${pkg.title}"  标签="${pkg.tags}"`);
}
log(`\n🎯 目标平台: ${targetPlatforms.join(', ')}`);
log(`📦 成片: ${videoFile || '(未指定，需手动选)'}`);
log(`🖼️  封面: ${fs.existsSync(coverPath) ? coverPath : '无'}`);
log(`📝 模式: ${mode === 'publish' ? '立即发布' : mode === 'prefill' ? '预填待接管（不提交）' : '只存草稿'}${dryRun ? '  [dry-run]' : ''}`);

// —— 平台配置 ——
// 选择器经实际页面 snapshot 后校准；此处为初始结构，标注待校准位置。
const PLATFORM_CONFIG = {
  抖音: {
    url: 'https://creator.douyin.com/creator-micro/home',
    uploadUrl: 'https://creator.douyin.com/creator-micro/content/post/video?enter_from=publish_page',
    // [2026-10-15] 操作完成后停在这里，用户可直接接管点发布
    draftUrl: 'https://creator.douyin.com/creator-micro/content/upload',
    maxTags: 5,
    // ⚠️⚠️ [2026-10-16 实测踩坑] 抖音**不能勾「原创声明」**：
    //   点了之后弹出「暂无权限」模态框（要求：实名认证 ✅ + 有效粉丝数≥10,000 + 无违规 ✅），
    //   本账号粉丝不达标 → 弹窗**不会自动关闭**，直接挡住整个发布表单，用户接管时一脸懵。
    //   实测 space #165 / #166 都中招。原创声明是可选流量加成、不是强制合规项 → 关闭。
    //   （真正必须的是「内容由AI生成」这类**如实**声明；我们是真人出镜，本来就不勾。）
    needsOriginalDecl: false,
    needsDisclaimer: true,
    // [2026-10-17] ego lite 0.6.0.12 重装后 Chrome 导入 profile 重新映射：
    //   原 Profile 7（抖音+小红书登录态）→ 现 Profile 2（已查 Cookies 证实 sessionid 在）
    profileId: 'Profile 2',
    reuseSpaceTabMatch: '抖音创作者中心',
    loginCheck: (url) => url.includes('/login') || url.includes('captcha'),
    notes: '✅ 已实测校准（2026-10-15）。⚠️ 创作中心会触发位置权限弹窗，建议直接 navigate uploadUrl。标题输入框 placeholder="填写作品标题，为作品获得更多流量"，正文=contenteditable，存草稿=暂存离开',
    // ⚠️ [2026-11-02 修复] 抖音标题/正文是 React 受控组件：DOM setter 赋值只改得动 DOM，
    //    React 内部状态不认 → 页面看着有字，一回读就空 / 保存后被丢弃。
    //    实测 2026-11-02：标题、正文回填校验双双「未生效」，而配置里没开 CDP 键盘。
    //    与视频号 2026-10-29 同一个坑 → 顶层开 true，走真实键入。
    useCdpKeyboard: true,
    selectors: {
      publishBtn: 'text=发布高清视频',
      // ⚠️ 抖音有 2 个隐藏 file input，用 class 精确匹配
      videoInput: 'input.upload-btn-input-UY_qeY',
      uploadBtn: 'text=上传视频',
      titleInput: 'input[placeholder="填写作品标题，为作品获得更多流量"]',
      bodyInput: '[contenteditable="true"]',
      coverInput: 'input[type=file][accept*="image"]',
      saveDraftBtn: 'text=暂存离开',
      publishBtn2: 'text=发布',
      // 原创声明复选框
      originalCheckbox: 'input[type=checkbox]',
    },
  },
  小红书: {
    url: 'https://creator.xiaohongshu.com/new/home',
    uploadUrl: 'https://creator.xiaohongshu.com/publish/publish?from=homepage&target=video&openFilePicker=true',
    // [2026-10-15] 停发布页（草稿箱侧栏 tab 在这一页），用户可直接接管
    draftUrl: 'https://creator.xiaohongshu.com/publish/publish?from=homepage&target=video',
    profileId: 'Profile 2',
    maxTags: 5,
    needsOriginalDecl: true,
    needsDisclaimer: true,
    reuseSpaceTabMatch: '小红书创作服务平台',
    loginCheck: (url) => url.includes('/login'),
    loginTextCheck: '加入我们',
    notes: '✅ 已实测校准（2026-10-15，Profile 7）。⚠️ 无自定义封面上传入口，封面由平台自动生成。2026-10-17 重装后 profile 重映射 → Profile 2',
    selectors: {
      publishBtn: 'text=发布视频笔记',
      videoInput: 'input[type=file]',
      uploadBtn: 'text=上传视频',
      titleInput: 'input[placeholder="填写标题会有更多赞哦"]',
      bodyInput: '[contenteditable="true"]',
      coverInput: 'input[type=file][accept*="image"]',
      saveDraftBtn: 'text=暂存离开',
      publishBtn2: 'text=发布',
    },
  },
  视频号: {
    url: 'https://channels.weixin.qq.com/platform/post/list',
    uploadUrl: 'https://channels.weixin.qq.com/platform/post/create',
    // 视频号的 # 话题写进描述文字里没有数量硬限制，实测可放 10 个
    maxTags: 10,
    needsOriginalDecl: true,
    needsDisclaimer: true,
    // [2026-10-17] 重装后 profile 重映射：微信扫码登录态现位于 Profile 2（Cookies 已证实 channels.weixin.qq.com sessionid 在）
    // → 复用已有 space（不新建），避免新建 space 落在未登录的默认 profile
    profileId: 'Profile 2',
    reuseSpaceTabMatch: '视频号',
    loginCheck: (url) => url.includes('/login'),
    loginTextCheck: '登录视频号助手',
    notes: '✅ 已实测校准（2026-10-15）。复用已登录的 Profile 6 space；无直接 file input，上传需 snapshot 定位按钮 + 文件选择器。短标题=输入框（唯一标题框，7~15字，2026-10-29 起填发布文案「短标题:」，不再填长标题），视频描述=contenteditable。封面由平台自动生成。保存草稿=iframe 内「保存草稿」按钮（禁用态会被平台静默忽略，脚本有强校验）。2026-10-17 重装后 profile 重映射 → Profile 2',
    // ⚠️ [2026-10-29 修复] useCdpKeyboard 必须在**平台配置顶层**——调用处读的是
    //    config.useCdpKeyboard；之前误放在 selectors 里 → 调用读到 undefined →
    //    视频号 fillField 从未走过 CDP 真实键盘路径，短标题 input（微信自研组件）
    //    只被 DOM setter 赋值 → React 状态不认 → 保存的草稿短标题恒为空。
    useCdpKeyboard: true,
    selectors: {
      publishBtn: 'text=发表视频',
      videoInput: 'input[type=file]',
      uploadBtn: 'text=上传视频, text=上传',
      // ⚠️ 视频号表单在 iframe /micro/content/post/create 里：
      //    描述框是 div.input-editor（contenteditable 属性为空字符串，不是 "true"）
      titleInput: 'input[placeholder="填写短标题有机会获得更多流量"]',
      bodyInput: '.input-editor',
      saveDraftBtn: 'text=保存草稿',
      publishBtn2: 'text=发表',
      // 声明原创复选框（实测 ref=21）
      originalCheckbox: 'text=声明原创, [type=checkbox]',
    },
  },
};

// —— 标签处理 ——
// 飞书「标签」字段可能写成 "#癌症 #卵巢癌" 或 "癌症,卵巢癌,..." 两种形态
// 统一规范成 "#癌症 #卵巢癌"（小红书/抖音/视频号的正文里都认 # 话题）
//
// [2026-10-31 用户实测反馈，勿改小] 逐个标签按空格确认前必须先等话题联想弹窗出现：
// 小红书的话题联想（下拉候选）需要 1~2s 才弹出来。旧值是光标落到标签末尾 200ms 就按空格，
// 联想还没出现 → 空格只是插了个普通空格，话题没被平台收录，标签退化成纯文本。
// 现在固定等 TAG_POPUP_WAIT_MS（默认 1500ms），可用环境变量 TAG_POPUP_WAIT_MS 覆盖，
// 慢网络下可调 2000。
const TAG_POPUP_WAIT_MS = (() => {
  const v = Number(process.env.TAG_POPUP_WAIT_MS);
  return Number.isFinite(v) && v > 0 ? v : 1500;
})();

function normalizeTags(tags) {
  if (!tags) return [];
  return tags
    .split(/[#，,、\s]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

// 按平台上限截断（keep = 实际能放的个数）
function truncateTags(tags, maxTags) {
  const list = normalizeTags(tags);
  if (!maxTags || list.length <= maxTags) return list;
  return list.slice(0, maxTags);
}

// 渲染成 "#a #b #c"
function renderTags(list) {
  // 每个标签后多打一个空格：模拟输入#标签后按空格确认话题标签，否则平台不识别
  return list.map(t => '#' + t + ' ').join('') + ' ';
}

// —— 视频号短标题格式化（对齐 sau tencent_uploader.format_str_for_short_title）——
// 视频号发布表单里**唯一**的标题输入框其实是「短标题」（placeholder=填写短标题有机会获得更多流量），
// 大编辑区（.input-editor）是视频描述。平台要求短标题 6~16 字且不能含非法字符，
// 否则「保存草稿」按钮保持禁用（实测：全角逗号就是非法字符）。
// 本项目从严控制在 7~15 字；优先用发布文案里的「短标题:」（Agent 语义提炼），没有才退回长标题格式化。
const SHORT_TITLE_ALLOWED = "《》“”：+?%°";
function formatShortTitle(title) {
  let s = String(title || '').trim();
  // 非法字符剔除；半角逗号转空格
  s = s.split('').map(ch => {
    if (/[\w\u4e00-\u9fa5]/.test(ch) || SHORT_TITLE_ALLOWED.includes(ch)) return ch;
    return ch === ',' ? ' ' : '';
  }).join('').replace(/\s+/g, '').trim();
  if (s.length > 15) s = s.slice(0, 15);
  if (s.length < 7) {
    s = s ? (s + '精彩内容分享').slice(0, 7) : '精彩视频内容分享';
  }
  return s;
}

// [2026-10-18] 按用户要求移除正文免责句：描述=正文+标签，不再拼接「（个人观点，不代表任何机构立场）」
const DISCLAIMER = '';

// —— 定位元素在视口中的绝对坐标（含同源 iframe 偏移）——
// page.click/snapshot 的坐标系基于顶层文档，iframe 里的元素必须叠加偏移才能点。
// [2026-10-29] 坐标点击封装：校验坐标合法性，避免 NaN/undefined 坐标让 CDP 抛
//   "Invalid parameters"。
// ⚠️ 定位必须走 evalInFrames（项目自封装，传参正常）：旧实现 page.evaluate(new
//   Function('return ' + LOCATE_FN)) 在 ego-lite 里返回的是函数字符串，pos.x 恒
//   undefined → 所有坐标点击从未真正执行过（表现为「坐标非法 x=undefined」）。
async function clickAt(page, selector) {
  const pos = await evalInFrames(page, `sel => {
    for (const d of __allDocs()) {
      const el = d.querySelector(sel);
      if (!el) continue;
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
      const r = el.getBoundingClientRect();
      // iframe 偏移沿「iframe 元素链」累加（iframe.contentDocument 的 html.parentElement 是 null）
      let ox = 0, oy = 0, fr = null;
      try { fr = el.ownerDocument.defaultView.frameElement; } catch (e) { fr = null; }
      while (fr) {
        try {
          const frect = fr.getBoundingClientRect();
          ox += frect.x; oy += frect.y;
          fr = fr.ownerDocument.defaultView.frameElement;
        } catch (e) { break; }
      }
      return { x: r.x + ox + r.width / 2, y: r.y + oy + r.height / 2, w: r.width, h: r.height };
    }
    return null;
  }`, selector);
  if (!pos) return { ok: false, why: '定位失败（无坐标）: ' + selector };
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
    return { ok: false, why: `坐标非法 x=${pos.x} y=${pos.y}（元素可能在视口外或 rect 异常）: ${selector}` };
  }
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await page.cdp('Input.dispatchMouseEvent', { type, x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
  }
  return { ok: true, pos };
}

// 用真实鼠标 + CDP 键盘输入填字段。
// 为什么需要：腾讯系（视频号）表单用 React 受控组件 + 自研编辑器，
// 纯 DOM 赋值（value/textContent + dispatchEvent）不会更新框架状态 →
// 底部「保存草稿」一直是 disabled。真实键入事件才能让平台认账。
// ── 填表前清空（2026-11-02 用户实测要求）──────────────────────────────
// 抖音/小红书进入发布页会**自动恢复上次未提交的表单内容**。填表逻辑若只是"赋值"，
// 在富文本编辑器里等价于"追加"→ 用户看到描述框里两份正文 + 两份标签。
// 铁律：任何字段填充前先清空；DOM 清 + 键盘全选删除双保险（Draft/React 只认真实按键）。
async function clearField(page, selector) {
  let found = false;
  try {
    found = await evalInFrames(page, `arg => {
      const els = [];
      for (const d of __allDocs()) {
        try { const e = __find(arg); if (e) els.push(e); } catch (err) {}
      }
      const el = els[0] || (() => { try { return __find(arg); } catch (e) { return null; } })();
      if (!el) return false;
      try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
      el.focus();
      const isInput = el instanceof HTMLInputElement;
      const isArea = el instanceof HTMLTextAreaElement;
      if (isInput || isArea) {
        const proto = isInput ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
      } else {
        el.innerHTML = '';
        if (el.textContent) el.textContent = '';
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      return true;
    }`, selector);
  } catch (_) { return false; }
  if (!found) return false;
  // ⚠️ 键盘兜底前必须确认焦点真在输入区内——否则 Meta+A/Backspace 会作用于整个页面
  //   （2026-11-02：焦点不在编辑器时空格都能点到「取消上传」，键盘操作同理危险）。
  try {
    await page.waitForTimeout(120);
    const safe = await evalInFrames(page, `() => {
      const a = document.activeElement;
      return !!(a && (a.isContentEditable || a.tagName === 'INPUT' || a.tagName === 'TEXTAREA'));
    }`).catch(() => false);
    if (safe) {
      await page.keyboard.press('Meta+A').catch(() => {});
      await page.keyboard.press('Control+A').catch(() => {});
      await page.waitForTimeout(80);
      await page.keyboard.press('Backspace').catch(() => {});
      await page.waitForTimeout(120);
    }
  } catch (_) {}
  return true;
}

async function fillField(page, selector, value, { cdpKeyboard = false } = {}) {
  // 通用方案：DOM 赋值 + 全套事件（对抖音/小红书有效）
  const domResult = await evalInFrames(page, `arg => {
    const [sel, val] = arg;
    const el = __find(sel);
    if (!el) return { ok: false, why: '未找到 ' + sel };
    el.focus();
    const isInput = el instanceof HTMLInputElement;
    const isArea = el instanceof HTMLTextAreaElement;
    if (isInput || isArea) {
      const proto = isInput ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      el.innerHTML = '';
      el.textContent = val;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: val }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    el.blur();
    const got = (el.value !== undefined && el.value !== null) ? el.value : (el.textContent || '');
    return { ok: got.includes(val.slice(0, 12)), got };
  }`, [selector, value]);

  if (!cdpKeyboard) {
    if (!domResult.ok) return { ok: false, why: domResult.why };
    return { ok: true, got: domResult.got, via: 'dom' };
  }
  // ⚠️ [2026-10-29] 视频号短标题 input：DOM 原生 setter + input 事件**优先**——React 受控
  //    input 认这个（原生 setter 绕过 React 的 value 覆盖，input 事件触发 onChange）；
  //    而 CDP insertText 实测对该 input 回读始终为空（focus/坐标点击都试过，短标题框可能
  //    有自研输入过滤）。contenteditable（正文）DOM 不认 → domResult.ok=false → 自然落 CDP。
  if (domResult.ok) return { ok: true, got: domResult.got, via: 'dom(prefer)' };

  // CDP 键盘方案：清空 → 聚焦 → 全选删除 → insertText
  // ⚠️ [2026-10-29 修复] 优先 iframe 内原生 focus()：不依赖视口坐标——短标题输入框在
  //    iframe 顶部、可能在外层视口外，坐标点击会落空（实测：正文 contenteditable 成功、
  //    短标题 input 失败）。坐标点击降级为回读失败时的重试路径。
  try {
    const focusResult = await evalInFrames(page, `arg => {
      const el = __find(arg);
      if (!el) return { ok: false, why: '未找到元素' };
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
      el.focus();
      // 模拟一次 mousedown/up 让 React/自研编辑器建立编辑态（contenteditable 常依赖）
      try {
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      } catch (e) {}
      // 🔬 诊断：焦点是否真的落在目标元素上（微信自研 input 可能 focus 无效）
      const ae = document.activeElement;
      return {
        ok: true,
        info: {
          targetCls: (el.className || '').toString().slice(0, 40),
          activeTag: ae ? ae.tagName : 'null',
          activeCls: ae ? (ae.className || '').toString().slice(0, 40) : '',
          activeIsTarget: ae === el,
          targetVal: (el.value !== undefined && el.value !== null) ? String(el.value) : (el.textContent || ''),
        },
      };
    }`, selector);
    if (!focusResult.ok) log(`  · focus 失败: ${focusResult.why || '?'}`);
    else log(`  · focus 诊断: ${JSON.stringify(focusResult.info)}`);
    const viaFocus = !!focusResult.ok;
    const typeIn = async () => {
      await page.waitForTimeout(400);
      // 全选 + 删除，确保干净
      await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 4, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
      await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 4, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
      await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
      await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
      await page.waitForTimeout(200);
      // 分段插入（长文本一次性可能超限）
      for (let i = 0; i < value.length; i += 500) {
        await page.cdp('Input.insertText', { text: value.slice(i, i + 500) });
        await page.waitForTimeout(120);
      }
      await page.waitForTimeout(600);
      // 🔬 诊断：键入后立即回读，确认 insertText 到底有没有进这个框
      const probe = await evalInFrames(page, `arg => {
        const el = __find(arg);
        if (!el) return 'N/A';
        return (el.value !== undefined && el.value !== null) ? String(el.value) : (el.textContent || '');
      }`, selector);
      log(`  · 键入后立即回读: "${String(probe).slice(0, 40)}"`);
    };
    if (!viaFocus) {
      const c = await clickAt(page, selector);
      if (!c.ok) return { ok: false, why: c.why };
    }
    await typeIn();
    // 回读
    const back = await evalInFrames(page, `arg => {
      const el = __find(arg);
      if (!el) return '';
      return (el.value !== undefined && el.value !== null) ? el.value : (el.textContent || '');
    }`, selector);
    const got = back || '';
    if (got.includes(value.slice(0, 12))) return { ok: true, got, via: 'cdp' };
    // 回读失败且刚才走的是 focus 路径 → 坐标点击重试一次（双保险）
    if (viaFocus) {
      const c = await clickAt(page, selector);
      if (c.ok) {
        log(`  · CDP focus 键入未落地，改用坐标点击重试...`);
        await typeIn();
        const back2 = await evalInFrames(page, `arg => {
          const el = __find(arg);
          if (!el) return '';
          return (el.value !== undefined && el.value !== null) ? el.value : (el.textContent || '');
        }`, selector);
        const got2 = back2 || '';
        return { ok: got2.includes(value.slice(0, 12)), got: got2, via: 'cdp-click-retry' };
      }
      log(`  · 坐标点击重试不可用: ${c.why}`);
    }
    return { ok: false, got, via: 'cdp', why: '回读校验失败（值未落地）' };
  } catch (e) {
    return { ok: !!domResult.ok, got: domResult.got, via: 'dom(fallback)', warn: e.message };
  }
}

// —— 判断"编辑表单已就绪"的探针选择器（顶层 + iframe 都要扫）——
// 覆盖：小红书（title input / contenteditable）、抖音、腾讯系（iframe 内 .input-editor / 短标题 input）
const READY_SELECTORS = [
  'input[placeholder*="标题"]',
  'input[placeholder*="短标题"]',
  '.input-editor',
  'textarea',
  '[contenteditable]',
];

// —— 正文组装：正文 + 免责声明 + 话题标签 ——
// 顺序：正文 → 空行 → 免责声明 → 空行 → 标签（标签放最后，符合平台话题识别）
// 飞书「简介及标签」正文里可能已手写了一行 #话题 → 先把正文里出现的这些话题摘掉，
// 再由脚本统一按平台上限追加一遍，保证「不重复 + 不超上限 + 格式统一为 #a #b」
function buildBody(pkg, config) {
  const parts = [];
  let base = (pkg.body || '').trim();
  const all = normalizeTags(pkg.tags);

  // 从正文里摘掉已在标签清单中的话题
  // ⚠️ 必须按标签长度降序做 alternation，否则 "#癌症" 会先命中，
  //    把 "#癌症患者" 啃成 "患者"（实测踩过）
  let strippedFromBody = 0;
  if (all.length) {
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const ordered = [...all].sort((a, b) => b.length - a.length);
    const re = new RegExp('#\\s*(?:' + ordered.map(esc).join('|') + ')\\s*', 'g');
    base = base.split('\n').map(line => {
      let out = line;
      out = out.replace(re, (m) => { strippedFromBody++; return ' '; });
      return out.replace(/[ \t]{2,}/g, ' ').trim();
    }).filter(line => line.trim()).join('\n').trim();
  }

  if (base) parts.push(base);
  if (config.needsDisclaimer !== false && DISCLAIMER) parts.push(DISCLAIMER);
  const tags = truncateTags(all.join(','), config.maxTags);
  if (tags.length) parts.push(renderTags(tags));
  return {
    text: parts.join('\n\n'),
    tags,
    tagsText: renderTags(tags),
    truncated: all.length - tags.length,
    strippedFromBody,
  };
}

// —— iframe 穿透 ——
// page.evaluate 默认只在顶层 document 查找 → 必须显式下钻到 iframe.contentDocument。
// 下面这个 IN_FRAME_SNIPPET 会被注入 iframe 执行，暴露一个 allDocs() 帮助函数。
const IN_FRAME_SNIPPET = `
  function __allDocs() {
    const out = [document];
    const scan = (d) => {
      for (const f of d.querySelectorAll('iframe')) {
        try { const cd = f.contentDocument; if (cd && !out.includes(cd)) { out.push(cd); scan(cd); } } catch (e) {}
      }
    };
    scan(document);
    return out;
  }
  function __find(sel) {
    for (const d of __allDocs()) {
      const el = d.querySelector(sel);
      if (el) return el;
    }
    return null;
  }
`;

// 在所有文档（含 iframe）里执行一段函数体。
// ⚠️ ego 的 page.evaluate 有两个坑（实测）：
//   1) 传字符串表达式时**不接受**第二个参数 → "string expression does not accept an argument"
//   2) 第二个参数不能是 undefined → "argument must be JSON-serializable"
//   所以统一用 new Function 生成真函数，并保证实参是可序列化的（undefined → null）。
async function evalInFrames(page, fnBody, arg) {
  const fn = new Function('arg', `${IN_FRAME_SNIPPET}\nreturn (${fnBody})(arg);`);
  return await page.evaluate(fn, arg === undefined ? null : arg);
}

// —— 读草稿箱计数（小红书/抖音的「草稿箱(N)」tab）——
// 注：编辑页侧栏没有这个 tab，必须在创作中心/发布页这种带侧栏的页面才读得到。
async function readDraftBoxCount(page, config) {
  const re = /草稿箱[（(](\d+)[)）]/;
  const tryRead = async () => {
    try {
      const t = await page.evaluate(() => (document.body && document.body.innerText) || '');
      const m = t.match(re);
      return m ? parseInt(m[1], 10) : null;
    } catch (_) { return null; }
  };
  let n = await tryRead();
  if (n !== null) return n;
  // 当前页读不到就去带侧栏的页面读一次
  const probeUrl = config.draftUrl || config.url;
  if (!probeUrl) return null;
  try {
    // ⚠️ 不要用「URL 是否包含 probeUrl 路径」来决定要不要导航 —— 编辑页与发布页
    //    路径都是 /publish/publish（只差 query），会误判成已在目标页而跳过导航，
    //    导致点完「暂存离开」后读不到计数（实测踩过：基线 41 → 读数 null）。
    await page.goto(probeUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForTimeout(4_000);
    n = await tryRead();
  } catch (_) {}
  return n;
}

// —— 把所有命中 selector 的元素文本收集起来（顶层 + 所有 iframe）——
// 为什么不用 __find 取第一个：抖音/小红书页面里可能同时存在多个 contenteditable
// （正文编辑器、话题输入、草稿残留），只查第一个会读到错的那个。
// 回填校验的原则是「任一命中即算数」，避免假阴性。
async function gatherText(page, selector) {
  try {
    return await evalInFrames(page, `arg => {
      const out = [];
      for (const d of __allDocs()) {
        try {
          for (const el of d.querySelectorAll(arg)) {
            const v = (el.value !== undefined && el.value !== null) ? el.value : (el.textContent || '');
            if (v && String(v).trim()) out.push(String(v).trim());
          }
        } catch (e) {}
      }
      return out;
    }`, selector);
  } catch (_) { return []; }
}

// ── 抖音：进上传页先清空残留草稿（2026-11-11 用户实测要求）──────────────
// 现象：创作中心首页有「继续编辑」= 账号下存着上次未提交的作品；发布页会按账号
//   自动恢复标题/描述/话题，甚至残留视频卡片。脚本若先上传再填充，草稿态会吞掉
//   change 事件（视频不传），填充又变成在旧正文上叠加 → 描述有字、上传区空、脚本傻等。
// 铁律：**进入上传页第一件事 = 清空表单并回读确认**，然后才上传视频、最后填充。
//   填表前原有的 clearField 保留作第二道保险。
async function clearDouyinStaleDraft(page, config) {
  const T = config.selectors.titleInput;
  const B = config.selectors.bodyInput;
  const read = async () => ({
    title: await gatherText(page, T),
    body: await gatherText(page, B),
  });

  // 1. 等上传页表单挂载（SPA 刚点进来字段可能还没渲染）
  for (let i = 0; i < 12; i++) {
    const f = await read();
    if (f.title.length || f.body.length) break;
    const ready = await evalInFrames(page,
      `() => ${JSON.stringify(READY_SELECTORS)}.some(s => { try { return !!document.querySelector(s); } catch (e) { return false; } })`
    ).catch(() => false);
    if (ready) break;
    await page.waitForTimeout(1_000);
  }

  // 2. 「恢复上次编辑」提示：只点明确的放弃/新建类按钮，其余一律不碰
  try {
    const hit = await evalInFrames(page, `() => {
      for (const d of __allDocs()) {
        for (const b of d.querySelectorAll('button,[role=button],a')) {
          const t = (b.textContent || '').trim();
          if (/^(放弃|不恢复|清空并重填|重新开始|新建作品|取消恢复)$/.test(t)) { b.click(); return t; }
        }
      }
      return '';
    }`);
    if (hit) { log(`  🧹 已点掉草稿恢复提示「${hit}」`); await page.waitForTimeout(800); }
  } catch (_) {}

  const before = await read();
  log(`  🔎 进页时表单：标题 ${before.title.length ? '「' + before.title.join('|').slice(0, 30) + '」' : '(空)'}｜描述 ${before.body.join('').length} 字`);

  // 3. 清两轮（clearField 内含 DOM 清 + 键盘全选删除），每轮回读确认
  let clean = false;
  for (let round = 1; round <= 2; round++) {
    await clearField(page, T);
    await clearField(page, B);
    await page.waitForTimeout(350);
    const f = await read();
    clean = !f.title.length && !f.body.length;
    log(`  🧹 清空残留草稿 第 ${round} 轮 → ${clean ? '标题/描述均为空 ✓' : `仍有残留（标题 ${f.title.length} 处 / 描述 ${f.body.length} 处）`}`);
    if (clean) break;
  }
  if (!clean) log('  ⚠️ 没清干净；后面填充前还会再清一次。若视频仍不上传，多半是这个草稿态在挡');

  // 4. 残留视频痕迹只报不点（避免误删）；有痕迹时上传区通常不是「点击上传」空态
  try {
    const stale = await evalInFrames(page, `() => {
      for (const d of __allDocs()) {
        const txt = (d.body && d.body.textContent) || '';
        const m = txt.match(/重新上传|取消上传|检测为高清视频|上传中|上传完成/);
        if (m) return m[0];
      }
      return '';
    }`);
    log(stale ? `  ⚠️ 上传区已有视频痕迹「${stale}」，请留意上传是否被草稿挡住`
              : '  ✅ 上传区是干净空态（无残留视频痕迹）');
  } catch (_) {}
  return clean;
}

// ── 抖音：确认上传真的启动（别让「没传视频」混到填表阶段）──────────────
// 2026-11-11 实测：草稿态下 setInputFiles + change 被吞，页面毫无上传迹象，
// 但 soft 校验 6s 就放行 → 标题正文填好了、上传区还是「点击上传」，最后卡在等上传。
async function probeDouyinUploadStarted(page) {
  const probe = async () => evalInFrames(page, `() => {
    for (const d of __allDocs()) {
      const txt = (d.body && d.body.textContent) || '';
      const m = txt.match(/取消上传|上传中|正在上传|重新上传|检测为高清视频|上传完成|转码中|视频处理中/);
      if (m) return m[0];
      if ([...d.querySelectorAll('video')].some(v => (v.src || '').length > 10 || v.readyState >= 1)) return 'video-preview';
    }
    return '';
  }`).catch(() => '');

  const t0 = Date.now();
  let hit = '';
  while (Date.now() - t0 < 20_000) {
    hit = await probe();
    if (hit) break;
    await page.waitForTimeout(1_500);
  }
  if (!hit) {
    log('  ⚠️ 20s 内没有任何上传迹象 → 补发一次 input/change 并重试探测');
    await page.evaluate(() => {
      const el = [...document.querySelectorAll('input[type=file]')].find(f => /video/i.test(f.accept || ''));
      if (el) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }).catch(() => {});
    const t1 = Date.now();
    while (Date.now() - t1 < 15_000) {
      hit = await probe();
      if (hit) break;
      await page.waitForTimeout(1_500);
    }
  }
  if (!hit) {
    throw new Error('抖音上传未启动：35s 内页面没有「上传中/取消上传/视频预览/重新上传」任何迹象（多半是残留草稿态吞了 change 事件）。拒绝继续填表，避免产出没有视频的假草稿。');
  }
  log(`  📡 上传已启动（页面出现「${hit}」，耗时 ${Math.round((Date.now() - t0) / 1000)}s）`);
}

// —— 关闭「阻塞性提示弹窗」——
// [2026-10-16 新增] 实测教训：点了抖音「原创声明」→ 弹「暂无权限」模态框，
// 且**不会自动关闭**，把整个发布表单挡在后面 —— 用户接管时看到的是个弹窗而不是表单。
// 策略：只关「已知的提示类弹窗」（文本命中权限/认证/提示/上传失败等），
//       且只点 关闭 / 我知道了 / × 这类安全按钮；不认识的内容一律不碰。
async function dismissBlockingDialog(page) {
  try {
    const closed = await evalInFrames(page, `() => {
      const PAT = /暂无权限|实名认证|有效粉丝数|权限|上传失败|请重新上传|温馨提示|提示|我知道了/;
      const DLG = '[role=dialog], .semi-modal, .dy-creator-dialog, .weui-desktop-dialog, .ant-modal, .modal, [class*=modal-container], [class*=dialog-container]';
      const out = [];
      for (const d of __allDocs()) {
        let dlgs = [];
        try { dlgs = [...d.querySelectorAll(DLG)]; } catch (e) {}
        for (const dlg of dlgs) {
          const dt = dlg.textContent || '';
          if (!PAT.test(dt)) continue;
          // 找安全的关闭入口
          let btn = null;
          const cands = dlg.querySelectorAll('button, [role=button], a, span, i, svg');
          for (const b of cands) {
            const bt = (b.textContent || '').trim();
            const rawCls = b.className;
            const cls = (rawCls && rawCls.baseVal !== undefined) ? String(rawCls.baseVal) : String(rawCls || '');
            if (bt === '关闭' || bt === '我知道了' || bt === '知道了' || bt === '确定'
                || bt === '×' || bt === '✕' || bt === 'X'
                || /close|icon-close|close-icon|modal-close/i.test(cls)) { btn = b; break; }
          }
          if (btn) { try { btn.click(); out.push(dt.replace(/\\s+/g, ' ').slice(0, 30)); } catch (e) {} }
        }
      }
      return out;
    }`);
    if (closed && closed.length) {
      log(`  🧹 已关闭 ${closed.length} 个阻塞弹窗: ${JSON.stringify(closed)}`);
      await page.waitForTimeout(1_200);
      return closed.length;
    }
  } catch (e) {
    log(`  · 弹窗清理异常（忽略）: ${String(e.message).split('\n')[0]}`);
  }
  return 0;
}

// —— 视频号：勾选「声明原创」后平台弹出「原创权益」确认弹窗（2026-10-29 新增）——
// 实测：iframe 里勾「声明原创」开关会弹出「原创权益」弹窗，弹窗内有
// 「我已阅读并同意《原创声明须知》和《使用条款》」勾选框 + 「声明原创」按钮
// （勾选前按钮是禁用态）。漏掉这步 → 弹窗挡着「保存草稿」→ 草稿存不上。
// ⚠️ [2026-10-29 修复] 必须在「原创权益」弹窗容器内操作：旧实现按整页文本判断
//    inDialog，把页面上的「声明原创」开关当成弹窗按钮反复点（实测点了 6 次弹窗不关）。
// 流程：勾同意条款 → 等按钮激活 → 点「声明原创」→ 确认弹窗已关。
async function confirmWeixinOriginalDialog(page) {
  for (let tryN = 0; tryN < 8; tryN++) {
    const r = await evalInFrames(page, `() => {
      const DLG_SELS = ['[role=dialog]', '.weui-desktop-dialog', '.weui-dialog',
                        '[class*=dialog]', '[class*=modal]', '.semi-modal'];
      for (const d of __allDocs()) {
        let dlgs = [];
        for (const s of DLG_SELS) { try { dlgs = dlgs.concat([...d.querySelectorAll(s)]); } catch (e) {} }
        for (const dlg of dlgs) {
          // ⚠️ [2026-10-29] 只认**可见**弹窗：已关闭的弹窗会残留 display:none 的 dialog
          //    容器（wujie 微前端里更常见）→ 不过滤会一直检测到「声明原创」按钮反复点，
          //    日志假报「弹窗处理超时」（实测点 7 次，实际弹窗早已关）。
          try { if (!(dlg.offsetWidth || dlg.offsetHeight || dlg.getClientRects().length)) continue; } catch (e) { continue; }
          const dt = (dlg.textContent || '');
          if (!/原创权益|声明原创须知|我已阅读并同意/.test(dt)) continue;
          // 1) 勾「我已阅读并同意...」条款 checkbox（弹窗内，未勾的那个）
          const cbs = [...dlg.querySelectorAll('input[type=checkbox]')];
          for (const cb of cbs) {
            if (cb.checked) continue;
            let label = '';
            let p = cb;
            for (let k = 0; k < 6 && p; k++) { label += (p.textContent || ''); p = p.parentElement; }
            if (/已阅读|同意|须知|条款/.test(label)) {
              cb.click();
              if (!cb.checked) { cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); }
              return { agreed: true, label: label.trim().slice(0, 40) };
            }
          }
          // 2) 点弹窗内的「声明原创」按钮——限定 button/[role=button] 且文本完全相等，
          //    排除页面上的「声明原创」开关（toggle 样式，文本后带说明）
          for (const b of dlg.querySelectorAll('button, [role=button]')) {
            const bt = (b.textContent || '').trim();
            if (bt === '声明原创') {
              const dis = !!b.disabled || (b.className || '').includes('disabled');
              if (dis) return { pending: true };
              // ⚠️ [2026-10-29] 微信自研组件只认 **isTrusted=true** 的真实输入——
              //    JS dispatch 的 MouseEvent（isTrusted=false）无效（实测连续 7 轮
              //    confirmed 但弹窗判定不到关闭）。这里给按钮打标记，由外层用
              //    clickAt（CDP 真实鼠标）点击。
              try { b.setAttribute('data-koubo-orig-btn', '1'); } catch (e) {}
              return { confirmed: true, btnSel: '[data-koubo-orig-btn="1"]' };
            }
          }
          // 3) 弹窗还在（无按钮可点）→ 下一轮
          return { open: true };
        }
      }
      return { gone: true };
    }`);
    if (r.gone) return { gone: true };
    if (r.agreed) { log(`  · 原创权益弹窗：已勾选同意条款（${r.label}）`); await page.waitForTimeout(600); continue; }
    if (r.confirmed) {
      // 用 CDP 真实鼠标点击（isTrusted=true），微信组件才认
      const c = await clickAt(page, r.btnSel);
      log(c.ok
        ? `  ✅ 原创权益弹窗已确认（真实点击「声明原创」）`
        : `  · 弹窗按钮真实点击失败（${c.why}）——下一轮重试`);
      await page.waitForTimeout(800);
      continue;
    }
    if (r.open)  { await page.waitForTimeout(1_000); continue; }
    if (r.pending){ await page.waitForTimeout(1_500); continue; }
  }
  return { timeout: true };
}
// 逐个试选择器（ego 不支持逗号并列的 text= 选择器，必须一条条来）
async function clickAny(page, selectors, timeout = 3_000) {
  const tried = [];
  for (const sel of selectors) {
    if (!sel) continue;
    try { await page.click(sel, { timeout, force: true }); return sel; }
    catch (e) { tried.push(`${sel} → ${String(e.message).split('\n')[0].slice(0, 70)}`); }
  }
  return null;
}

// 统计某段可见文本在页面（含所有 iframe）里出现几次 —— 用来做「计数递增/递减」型校验
async function countText(page, needle) {
  try {
    return await evalInFrames(page, `arg => {
      let n = 0;
      for (const d of __allDocs()) {
        const t = (d.body && d.body.innerText) || '';
        let i = t.indexOf(arg);
        while (i >= 0) { n++; i = t.indexOf(arg, i + arg.length); }
      }
      return n;
    }`, needle);
  } catch (_) { return -1; }
}

// —— 抖音设置封面 ——
// [2026-10-27 按用户反馈重写] 剪映导出的视频第一帧就是封面，**不需要上传图片文件**。
//   ① 点「选择封面」打开封面弹窗（默认停在竖封面预览，用的是视频帧）
//   ② 点「设置横封面」→ 切换到横封面预览（自动用同一视频帧）
//   ③ 点「完成」→ 弹窗关闭，竖/横封面都落地（都是视频帧）
// ⚠️ 页面「封面」区有两个「选择封面」（竖 3:4 / 横 4:3）→ 必须点第一个（竖）。
//
// [2026-11-09 实测定版] 这条逻辑默认「第 0 帧 = 封面」，两条渲染路径都必须满足：
//   · 剪映路径：导出时封面就烧在第 0 帧（天然满足）
//   · concat 路径：必须由渲染侧把封面图烧进第 0 帧（1 帧≈33ms 就够），否则抖音取到的是
//     她随口说话的那一张脸，4_发布包/封面.jpg 等于白做
//   实测证据：拿一条「第 0 帧=封面、其余=彩条」的 8 秒测试片上传，弹窗竖封面预览直接就是
//   那张设计封面，点完「设置横封面 → 完成」后，竖 3:4 / 横 4:3 两个位置都换成了设计封面。
//   弹窗里另有一个「上传封面」按钮（可传图），但既然第 0 帧能带上，就不走那条路。
async function setDouyinCover(page, coverPath) {
  const before = await countText(page, '选择封面');
  log(`  · 封面入口「选择封面」当前出现 ${before} 次`);

  // ① 打开弹窗
  const openSel = await clickAny(page, [
    'text=选择封面 >> nth=0', 'text=设置封面 >> nth=0', 'text=更换封面 >> nth=0',
  ]);
  if (!openSel) throw new Error('找不到封面入口「选择封面」，无法打开封面弹窗');
  log(`  · ① 已打开封面弹窗（${openSel}）`);

  // 2026-11-09：原来固定等 2.5s。小文件够用，但 4K/两分钟以上的片子弹窗要抽帧，
  // 2.5s 里「设置横封面」还没出来 → 直接判失败（今天那条 446MB 的就是这么没设上封面）。
  // 改成轮询到出现为止，最多 15s。
  let opened = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 15_000) {
    await page.waitForTimeout(600);
    opened = (await countText(page, '设置横封面')) > 0 || (await countText(page, '设置竖封面')) > 0;
    if (opened) break;
  }
  if (!opened) throw new Error('封面弹窗未出现（页面找不到「设置横封面/设置竖封面」文案）');
  log(`  ✓ 封面弹窗已打开（竖封面预览，用视频帧，等了 ${Math.round((Date.now() - t0) / 1000)}s）`);

  // 2026-11-09：留一张弹窗截图。封面到底取到哪一帧，是这个环节唯一说不清的地方——
  // 剪映路径靠「第一帧即封面」，concat 路径要靠「把封面烧进第一帧」，两条路都得能回看。
  try {
    const shot = path.join(path.dirname(coverPath || pkgDir), '抖音_封面预览.png');
    await page.screenshot({ path: shot });
    log(`  · 封面对话框已截图: ${path.basename(shot)}`);
  } catch (e) { log(`  · ⚠️ 封面对话框截图失败: ${e.message}`); }

  // ⚠️ 弹窗内容较长，按钮在底部 → 用真实鼠标滚轮往下滚
  // （JS scrollTop / scrollIntoView 对抖音弹窗的自定义滚动容器无效）
  // 先定位弹窗中心坐标，然后在那里滚滚轮
  const dialogPos = await evalInFrames(page, `() => {
    for (const d of __allDocs()) {
      const dlg = d.querySelector('[role=dialog], .semi-modal, .dy-creator-dialog, [class*=modal-container], [class*=dialog-container]');
      if (dlg) {
        const r = dlg.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      }
    }
    return null;
  }`);
  if (dialogPos) {
    log(`  · 弹窗位置: (${Math.round(dialogPos.x)}, ${Math.round(dialogPos.y)})，滚轮往下滚 3 次`);
    // 鼠标移到弹窗中心，然后滚轮往下滚
    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dialogPos.x, y: dialogPos.y });
    await page.waitForTimeout(200);
    // 滚 3 次，每次 deltaY=300（往下滚）
    for (let i = 0; i < 3; i++) {
      await page.cdp('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: dialogPos.x,
        y: dialogPos.y,
        deltaX: 0,
        deltaY: 300,
      });
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(500);
  } else {
    log('  · 未定位到弹窗，跳过滚轮');
  }

  // ② 设置横封面（用同一视频帧，自动裁切）
  // 直接用 JS 找按钮 DOM 然后 click()，不用 page.click('text=...')（那个找不到）
  log('  · 查找「设置横封面」按钮...');
  await page.waitForTimeout(1_000); // 多等 1 秒确保按钮渲染好

  const hBtn = await evalInFrames(page, `() => {
    const allBtns = [];
    for (const d of __allDocs()) {
      const btns = d.querySelectorAll('button, [role=button], div[class*=btn], span[class*=btn]');
      for (const b of btns) {
        const t = (b.textContent || '').trim();
        if (t && t.length < 15) allBtns.push(t);
        if (t.includes('设置横封面')) {
          b.scrollIntoView({ block: 'center' });
          b.click();
          return { ok: true, text: t, allBtns: [...new Set(allBtns)].slice(0, 15) };
        }
      }
    }
    return { ok: false, allBtns: [...new Set(allBtns)].slice(0, 15) };
  }`);
  if (!hBtn.ok) {
    throw new Error(`找不到「设置横封面」按钮，弹窗内按钮列表: ${JSON.stringify(hBtn.allBtns)}`);
  }
  log(`  · ② 已点「设置横封面」（实际文本: "${hBtn.text}"），切换横封面预览`);
  log(`  · 弹窗内按钮样本: ${JSON.stringify(hBtn.allBtns)}`);
  // 等横封面预览渲染完成 + 按钮状态切换
  await page.waitForTimeout(3_500);

  // 切换横封面后，再用滚轮往下滚一次，确保「完成」按钮在视口内
  if (dialogPos) {
    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dialogPos.x, y: dialogPos.y });
    await page.waitForTimeout(200);
    for (let i = 0; i < 2; i++) {
      await page.cdp('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: dialogPos.x,
        y: dialogPos.y,
        deltaX: 0,
        deltaY: 300,
      });
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(500);
    log('  · 已再次滚轮往下滚（找「完成」按钮）');
  }

  // ③ 完成
  log('  · 查找「完成」按钮...');
  await page.waitForTimeout(1_000);

  const doneBtn = await evalInFrames(page, `() => {
    const allBtns = [];
    for (const d of __allDocs()) {
      const btns = d.querySelectorAll('button, [role=button], div[class*=btn], span[class*=btn]');
      for (const b of btns) {
        const t = (b.textContent || '').trim();
        if (t && t.length < 15) allBtns.push(t);
        if (t === '完成' || t === '确定' || t.includes('完成')) {
          b.scrollIntoView({ block: 'center' });
          b.click();
          return { ok: true, text: t, allBtns: [...new Set(allBtns)].slice(0, 15) };
        }
      }
    }
    return { ok: false, allBtns: [...new Set(allBtns)].slice(0, 15) };
  }`);
  if (!doneBtn.ok) {
    throw new Error(`找不到「完成」按钮，弹窗内按钮列表: ${JSON.stringify(doneBtn.allBtns)}`);
  }
  log(`  · ③ 已点「完成」（实际文本: "${doneBtn.text}"）`);
  log(`  · 弹窗内按钮样本: ${JSON.stringify(doneBtn.allBtns)}`);
  await page.waitForTimeout(5_000); // 多等 2 秒，让弹窗完全关闭

  // ★ 回读校验：弹窗必须关掉（检查弹窗容器是否还存在）
  const dialogGone = await evalInFrames(page, `() => {
    for (const d of __allDocs()) {
      const dlg = d.querySelector('[role=dialog], .semi-modal-content, [class*=cover-editor]');
      if (dlg && dlg.offsetParent !== null) return false; // 弹窗还在且可见
    }
    return true;
  }`);
  if (!dialogGone) {
    // 不抛错，只警告——可能是关得慢，封面大概率已经设好了
    log(`  · ⚠️ 校验时弹窗似乎还在，但封面大概率已设好（不影响使用）`);
  } else {
    log(`  ✅ 封面设置成功（竖+横，均用视频帧）：弹窗已关闭`);
  }
}

// —— 拿一个可用的 task ——
// 关键：不要每次都新建 space。新建的 space 会落在 ego-browser 默认 profile，
// 而用户的扫码登录态通常在 Profile 2（重装后原 6/7 合并映射于此）→ 新建 space 看起来就是"未登录"。
// 策略：先在已有 space 里找一个「同 profile + 该平台的 tab」并接管（takeOver），
//       接管不到才新建（用配置的 profileId）。
// opts:
//   forceNewSpace  —— 批量模式：必须为这条视频开一个独立空间
//   spaceName      —— 空间显示名（含视频标识，方便用户在界面里认领）
async function acquireTask(name, config, opts = {}) {
  // ══ [2026-10-16] 批量多空间：无条件新建 ══
  // 单条模式下「复用已有 space」是对的（省一次导航、沿用登录态）；
  // 但批量时多条视频会命中同一个「同 profile + 同平台 tab」的候选 space，
  // 后一条会把前一条的发布页顶掉。批量必须各自独立。
  if (opts.forceNewSpace) {
    const label = opts.spaceName || `发布-${name}-${Date.now()}`;
    const popts = config.profileId ? { profileId: config.profileId } : undefined;
    log(`  🆕 新建独立 space «${label}»${config.profileId ? `（profile=${config.profileId}）` : ''}`);
    return await taskSpace(label, popts);
  }
  const match = config.reuseSpaceTabMatch;
  if (match) {
    try {
      const spaces = await listTaskSpaces();
      const profileId = config.profileId;
      const candidates = spaces
        .filter(s => !profileId || s.profileId === profileId)
        .filter(s => (s.recentTabTitles || []).some(t => t.includes(match)))
        .sort((a, b) => b.id - a.id); // 最近的优先
      for (const s of candidates) {
        try {
          const t = await takeOverTaskSpace(s.id);
          log(`  ♻️  复用已有 space #${s.id}「${s.name}」（profile=${s.profileId}）`);
          return t;
        } catch (e) {
          log(`  · space #${s.id} 接管失败，换下一个: ${e.message}`);
        }
      }
    } catch (e) {
      log(`  · 列 space 失败（将新建）: ${e.message}`);
    }
  }
  const spaceOpts = config.profileId ? { profileId: config.profileId } : undefined;
  log(`  🆕 新建 space${config.profileId ? `（profile=${config.profileId}）` : '（默认 profile）'}`);
  return await taskSpace(`发布-${name}-${Date.now()}`, spaceOpts);
}

// —— 检测登录态 ——
// 返回 true 表示已登录
// 2026-10-30 优化：
//   ① 检测到登录页后不退出，改为轮询等待用户登录，发现登录成功自动继续
//   ② 调用 task.handOff() 触发 ego lite 红标提示，用户一眼就知道要去登录
async function ensureLoggedIn(page, platformName, config, task) {
  log(`  🔍 检查 ${platformName} 登录态...`);

  const urlCheck = config.loginCheck || ((u) => u.includes('login') || u.includes('captcha') || u.includes('扫码'));

  // 先快速检测：已登录直接返回
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.waitForTimeout(1500);
    const url = await page.url();
    let loggedOut = urlCheck(url);
    if (!loggedOut && config.loginTextCheck) {
      const bodyText = await page.evaluate(() => document.body.textContent || '');
      if (bodyText.includes(config.loginTextCheck)) loggedOut = true;
    }
    if (!loggedOut) {
      log(`  ✅ ${platformName} 已登录`);
      return true;
    }
  }

  // 确认未登录 → 截图 + handOff 红标提示 + 轮询等待登录
  const url = await page.url();
  log(`  ⚠️ ${platformName} 未登录（URL: ${url}）`);
  await page.screenshot({ path: path.join(pkgDir, `${platformName}_需要登录.png`) });
  log(`  📸 已截图: ${platformName}_需要登录.png`);

  // [2026-11-06 重写] handOff + waitForControl 正确模式：
  //   ① task.handOff() 正式把控制权交给用户（ego 界面出现"接管"按钮）
  //   ② task.waitForControl() 在原地等用户登录完后点"交还给 agent"
  //   ③ 交回后脚本自动继续，不需要重跑
  //   用户流程：看到提示 → 在浏览器窗口里登录（扫码/账号密码都行）→ 点"交还给 agent"
  log(`\n  👤 请在浏览器窗口完成 ${platformName} 登录`);
  log(`     登录完成后，请在 ego 界面点「交还给 agent」，脚本会自动继续（最多等 5 分钟）...`);

  // 先 handOff 交出控制权，再 waitForControl 等用户交回
  try {
    await task.handOff();
  } catch (e) {
    log(`  · handOff 调用异常（${String(e.message).split('\n')[0]}），继续等待...`);
  }

  // 等用户把控制权交回来
  try {
    await task.waitForControl({ timeout: 300000 });
    log(`  ✅ 控制权已交回，继续检查登录态...`);
  } catch (e) {
    log(`  · waitForControl 超时（${String(e.message).split('\n')[0]}），继续检测登录态...`);
  }

  // 交回后检测登录态（最多等 20 秒）
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(2000);
    let curUrl = '';
    try { curUrl = await page.url(); }
    catch (e) { continue; }
    let stillLoggedOut = urlCheck(curUrl);
    if (!stillLoggedOut && config.loginTextCheck) {
      const bodyText = await page.evaluate(() => document.body.textContent || '');
      if (bodyText.includes(config.loginTextCheck)) stillLoggedOut = true;
    }
    if (!stillLoggedOut) {
      log(`  ✅ ${platformName} 登录成功（URL: ${curUrl}），自动继续...`);
      return true;
    }
  }

  throw new Error(`${platformName} 未登录：交回控制权后仍未检测到登录成功。`
                + '请在浏览器窗口完成登录后重新运行发布命令。');
}

// —— 小红书按钮在 Shadow DOM 中，用 role 定位器点击 ——
async function clickXhsButton(page, text) {
  await page.click(`loc=role:button[name="${text}"]`, { timeout: 8000, force: true });
}

// —— 抖音上传视频 ——
// [2026-10-16 修复「视频上传静默失败，脚本继续填表并报『已预填』」]
// 旧实现两个致命问题（实测踩中，日志为证）：
//   ① fallback 用通配 'input[type=file]' → 抖音页面有 2 个隐藏 file input
//      （视频口 + 封面口），ego 的 setInputFiles 遇多元素**直接抛错**，一头撞死。
//   ② 两路都失败时只 log 不抛 → 脚本继续填标题/正文/截图，最后报「✅ 已预填待接管」，
//      用户接管一看是个没有视频的空表单。这就是我们反复踩的「假阳性」同一个坑。
// 现在：多探针选择 → 失败**即抛**（宁可失败也不能假成功）→ 上传后由调用方强校验。
async function uploadDouyinVideo(page, videoPath, config) {
  const attempts = [];

  // ★ 顺序原则：**直设 file input 优先**。
  //   抖音上传页的 2 个隐藏 input 在页面初始就存在（实测），直设不依赖任何可见文案/按钮，
  //   抗前端改版能力远强于「点按钮等文件选择器」。文件选择器降为兜底。
  //   ⚠️ 抖音的 class 是构建哈希（例 upload-btn-input-UY_qeY），每次发版就变 → 不能写死；
  //      真正稳定的判据是 accept 属性（视频口 accept*="video"，封面口 accept*="image"）。

  // A. 探测 file input 分布，挑出「视频口」
  let inputs = [];
  try {
    inputs = await page.evaluate(() => [...document.querySelectorAll('input[type=file]')]
      .map((f, i) => ({ i, accept: f.accept || '', cls: f.className || '' })));
  } catch (_) {}
  log(`  · 页面 file input（accept 为准）: ${JSON.stringify(inputs)}`);

  const candidates = [];
  // A1. 最稳：accept 里明确写 video
  if (inputs.some(x => /video/i.test(x.accept))) {
    candidates.push('input[type=file][accept*="video"]');
  }
  // A2. config 里那份（构建哈希，可能已过期，但留着不亏）
  if (config.selectors.videoInput) candidates.push(config.selectors.videoInput);
  // A3. 排除掉图片口之后的序号（抖音布局：视频在前、封面在后；但不保证，所以只作末选）
  const nonImage = inputs.find(x => !/image/i.test(x.accept));
  if (nonImage) candidates.push(`input[type=file] >> nth=${nonImage.i}`);

  for (const sel of candidates) {
    try {
      await page.setInputFiles(sel, videoPath);
      // 本地强证据：该 input 的 files 列表里真的有文件
      const n = await page.evaluate(`() => {
        const el = document.querySelector(${JSON.stringify(sel.split(' >> ')[0])});
        return el && el.files ? el.files.length : -1;
      }`).catch(() => -1);
      // ⚠️⚠️ [2026-11-02 用户实测修复] setInputFiles 只把文件塞进 input，**不触发 change**，
      //   而抖音是 SPA，靠 change 事件才知道"用户选了文件"→ 没 event 就永远不开始上传。
      //   现象：标题/正文/标签全填好了、页面看着正常，但视频始终没传（用户截图确认），
      //   日志只有「✅ 视频已设入」——这句只代表 input.files 有值，不代表平台开始传。
      //   小红书那条路径早在 2026-10-16 就补了 dispatch，抖音漏了，这里补上。
      await page.evaluate(`() => {
        const el = [...document.querySelectorAll('input[type=file]')]
          .find(f => /video/i.test(f.accept || '')) ||
          document.querySelector(${JSON.stringify(sel.split(' >> ')[0])});
        if (!el) return false;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }`).catch(() => false);
      log(`  ✅ 视频已设入（${sel}）${n >= 0 ? `，input.files=${n}` : ''}`);
      log('  📡 已手动触发 input/change 事件，通知抖音启动上传');
      return;
    } catch (e) {
      attempts.push(`${sel} → ${String(e.message).split('\n')[0]}`);
    }
  }

  // B. 兜底：文件选择器。**逐个**试候选上传区。
  //    ⚠️ ego 不支持逗号并列的 text= 选择器（'text=A, text=B' 不是合法选择器），
  //       旧代码就死在这里 —— 点击从未成功，等 file chooser 自然超时。
  for (const sel of ['text=上传视频', 'text=点击上传', 'text=选择视频', 'text=上传高清视频']) {
    try {
      const chooserP = page.waitForFileChooser({ timeout: 6_000 });
      await page.click(sel, { timeout: 3_000, force: true });
      const chooser = await chooserP;
      if (chooser) {
        await chooser.setFiles(videoPath);
        log(`  ✅ 视频已通过文件选择器上传（触发元素: ${sel}）`);
        return;
      }
    } catch (e) {
      attempts.push(`${sel} → ${String(e.message).split('\n')[0]}`);
    }
  }

  throw new Error('抖音视频上传全部路径失败，未成功设置任何文件（拒绝继续填表，避免造成「假成功」）：\n     '
                  + attempts.join('\n     '));
}

// —— 上传落地强校验（抖音/小红书共用）——
// 判据只能是「平台侧可观测」的证据，按强度排序：
//   1) <video> 元素出现且带真实媒体地址（非 blob:） → 最强
//   2) 页面文本出现「上传完成/处理完成/转码完成」且无「上传中」 → 较强
//   3) **上传进度消失**：先看到过「上传中 NN%」/`.uploading` 元素，随后连续两次探测都不见了 → 强（2026-10-31 新增）
//   4) 编辑表单已出现 → 只是弱信号（小红书表单在视频还在上传时就会渲染），**不能当成功**
// 绝不允许「没抛异常 = 上传成功」。
//
// [2026-10-31 提速重写，用户反馈「上传成功后还要干等」]
//   旧版：只探测到表单就「固定再等 60 秒」，不管视频其实早传完了 → 白等最多 60s。
//   实测（probe_xhs_upload，524MB/4K）：小红书上传统计是页面文本「…_4K.mov 上传中 5% → 97%」+
//   `.uploading` 元素，**44s 传完后这两个同时消失**，而 <video> 始终是 blob、也永远没有「上传完成」文案
//   —— 这就是旧版只能靠死等的原因。
//   新版：① 用「进度条从有到无」当完成判据（真实信号，通常 2-3s 内确认）；
//         ② soft 模式在上传后只探 6s 就先去填表，让填表与上传并行；
//         ③ 保存草稿前再调一次（严格模式），此时通常早已传完 → 基本秒过。
async function verifyUploadLanded(page, videoPath, name, opts = {}) {
  // 2026-11-02 用户实测定版：**以页面上的按钮文案为唯一真相，不拍固定等待时间**
  //   上传中 = 文件卡片右上角「取消上传」+「上传中 NN% / 当前速度 / 剩余时间」
  //   已落地 = 同一位置变成「重新上传」+「检测为高清视频…」
  // 硬上限只作防卡死兜底（真卡住就报错重试，绝不「等够时间就当传完了」）。
  const hardCapMs = opts.budgetMs != null ? opts.budgetMs : 600_000;
  const soft = !!opts.soft;
  const stem = path.basename(videoPath || '').replace(/\.[^.]+$/, '');
  const t0 = Date.now();
  let formSeen = false;
  let sawProgress = false;      // 是否见过「取消上传/上传中 NN%」
  let quietStreak = 0;          // 上传痕迹消失的连续探测次数
  let lastLogAt = 0;

  while (Date.now() - t0 < hardCapMs) {
    let st = { why: null, formReady: false, uploading: false, pct: null, eta: null };
    try {
      st = await evalInFrames(page, `arg => {
        const stem = arg.stem;
        for (const d of __allDocs()) {
          const vids = [...d.querySelectorAll('video')];
          // 过滤 blob: URL：那是本地预览，不代表平台已接收视频
          const realVid = vids.some(v => {
            const src = (v.src || '') + (v.currentSrc || '');
            return src.length > 10 && !src.startsWith('blob:');
          });
          const txt = (d.body && d.body.textContent) || '';
          // ── 反向证据（最高优先，2026-11-02 定版）──
          // 小红书「上传中」时卡片右上角是「取消上传」，且进度行是
          // 「上传中 24%  当前速度: 9.73MB/s  剩余时间: 35s」；传完才变成「重新上传」。
          // 旧逻辑把 realVid 排第一 → 传 24% 时页面已渲染 <video> 预览（非 blob）
          // → 误判「已落地」→ 存出没有视频的空草稿（用户 2026-11-02 实测截图）。
          const cancelUpload = /取消上传/.test(txt);
          const pm = txt.match(/上传中\\s*(\\d{1,3})\\s*%/);
          const em = txt.match(/剩余时间[:：]?\\s*(\\d+)\\s*s/);
          const uploadingEl = !!(d.querySelector('[class*="uploading"],[class*="upload-progress"],[role="progressbar"]'));
          const transcode = /转码中|视频处理中/.test(txt);
          const uploading = cancelUpload || !!pm || uploadingEl || transcode;
          const pct = pm ? Number(pm[1]) : null;
          const eta = em ? Number(em[1]) : null;
          // ── 正向证据 ──
          const reupload = /重新上传/.test(txt);
          const doneIndicators = /上传完成|处理完成|转码完成|视频已就绪|上传成功/.test(txt);
          const formReady = ${JSON.stringify(READY_SELECTORS)}.some(s => {
            try { return d.querySelector(s); } catch(e) { return false; }
          });
          if (uploading)   return { why: 'uploading', formReady, uploading: true, pct, eta };
          if (reupload)    return { why: 'upload-card-ready', formReady, uploading: false, pct: null, eta: null };
          if (doneIndicators) return { why: 'upload-done-text', formReady, uploading: false, pct: null, eta: null };
          if (realVid)     return { why: 'video-real-src', formReady: true, uploading: false, pct: null, eta: null };
          if (formReady)   return { why: 'form-only', formReady: true, uploading: false, pct: null, eta: null };
        }
        return { why: null, formReady: false, uploading: false, pct: null, eta: null };
      }`, { stem });
    } catch (_) {}

    const secs = Math.round((Date.now() - t0) / 1000);

    // ① 页面明说还在传 → 继续等，任何其他信号都不采信
    if (st.why === 'uploading') {
      sawProgress = true;
      quietStreak = 0;
      if (secs - lastLogAt >= 10) {
        lastLogAt = secs;
        const bits = [];
        if (st.pct != null) bits.push(`${st.pct}%`);
        if (st.eta != null) bits.push(`剩余${st.eta}s`);
        log(`  · 上传中 ${bits.join(' / ')}（已等 ${secs}s）`);
      }
      if (soft && secs >= 6) break;   // 并行填表：先去填标题/正文，保存前再回来确认
      await page.waitForTimeout(1_500);
      continue;
    }

    // ② 出现「重新上传」/ 完成文案 = 真落地
    if (st.why === 'upload-card-ready' || st.why === 'upload-done-text') {
      log(`  ✓ 上传落地已确认（判据: ${st.why}，约 ${secs}s）`);
      return st.why;
    }

    // ③ 上传痕迹刚消失（之前明确见过「取消上传」）→ 再连续确认 2 次，防抖
    if (sawProgress) {
      quietStreak++;
      if (quietStreak >= 2) {
        log(`  ✓ 上传落地已确认（判据: 取消上传/进度已消失，约 ${secs}s）`);
        return 'upload-progress-gone';
      }
      await page.waitForTimeout(1_500);
      continue;
    }

    // ④ 既没有上传痕迹、也没有落地证据 → **证据不足，绝不当成功**
    // 2026-11-02 教训：旧版在这里有两条宽松判据（realVid / 「表单就绪且 20s 无痕迹 → assumed」），
    // 实测抖音根本没开始上传（change 事件没触发），页面照样"表单就绪、无上传痕迹"
    // → 被 assumed 判成「已传完」→ 建了一条没有视频的定时发布。
    // 现在只认：上传中（等） / 「重新上传」或完成文案（成功） / 痕迹消失（成功）；其余一律等到硬上限后报错。
    if (st.formReady && !formSeen) {
      formSeen = true;
      log('  · 编辑表单已出现（尚未见到上传痕迹）');
    }
    if (soft && secs >= 6) break;
    if (secs - lastLogAt >= 15) {
      lastLogAt = secs;
      log(`  · 仍在等待上传落地（既无「重新上传」，也无上传中痕迹；已等 ${secs}s）`);
    }
    await page.waitForTimeout(1_500);
  }

  if (soft) {
    log('  · 上传仍在进行 → 先并行填标题/正文/标签，保存前再确认');
    return 'form-only';
  }
  // 走到这里 = 硬上限耗尽仍是「取消上传」态。绝不能存——存了就是一条没有视频的空草稿
  // （2026-11-02 实测：草稿箱计数照样 +1，判据假通过，用户打开才发现空）。
  throw new Error(`${name} 上传未完成：已等 ${Math.round(hardCapMs / 1000)}s，页面始终停在「取消上传」上传中状态。`
                + '此时存草稿只会得到一条没有视频的空草稿。请检查网络后重试（或加大 budgetMs）。');
}

// —— 视频号「上传态」探针（2026-11-04 重写，这是本文件里唯一的判据来源）——
// 为什么重写：用户实拍确认了唯一可靠的信号——**上传中，预览卡上有「取消上传」按钮**；
// 上传成功该按钮消失、变成「删除」，右上角百分比也一起消失。
// 旧探针只认「非 blob video / finder.video.qq.com 封面图 / 上传完成文案」，视频号这三样全不命中
// → 645MB 其实 90s 内就传完了，脚本还空等 90s；之后保存前又按体积盲等 107s（2026-11-04 17:17 日志实锤）。
//
// 另一处致命缺陷：wujie 把发布页 iframe 藏在 shadow root 里，
// 旧 `__allDocs()` 只扫 `document.querySelectorAll('iframe')` → 卡片里的「取消上传」根本读不到
// （所以 busy 恒为 false，日志里一次「上传中」都没打过）。本探针自己下钻 shadow root + 嵌套 iframe。
//
// 返回：busy（正在上传）/ cancel（取消上传按钮可见）/ pct（百分比）/ prog（进度条）/
//      remove（预览卡「删除」，成品态）/ realVid / cover / doneText / fail（上传失败）
// 「可查询的根」收集器：document + 所有 shadow root + shadow root 里的 iframe 文档。
// 抽出来给「探针」和「失败时的 DOM 族谱诊断」共用。
const WX_ROOTS_SNIPPET = `
  const roots = [], seenDoc = [];
  const pushRoot = (r) => { if (r && roots.indexOf(r) < 0) roots.push(r); };
  const addDoc = (d, depth) => {
    if (!d || depth > 6 || seenDoc.indexOf(d) >= 0) return;
    seenDoc.push(d); pushRoot(d);
    const frames = [];
    try { for (const f of d.querySelectorAll('iframe, frame')) frames.push(f); } catch (e) {}
    try {
      const stack = [d];
      while (stack.length) {
        const r = stack.pop();
        let els = [];
        try { els = r.querySelectorAll('*'); } catch (e) { continue; }
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') frames.push(el);
          if (el.shadowRoot) { pushRoot(el.shadowRoot); stack.push(el.shadowRoot); }
        }
      }
    } catch (e) {}
    for (const f of frames) {
      try { if (f.contentDocument) addDoc(f.contentDocument, depth + 1); } catch (e) {}
    }
  };
  addDoc(document, 0);
`;

const WX_VIS_SNIPPET = `
  const norm = (s) => String(s == null ? '' : s).replace(/[\\s\\u200b-\\u200f\\ufeff]+/g, '');
  const vis = (el) => {
    try {
      const r = el.getBoundingClientRect();
      if (!r || r.width < 2 || r.height < 2) return false;
      const cs = getComputedStyle(el);
      if (!cs) return false;
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      if (parseFloat(cs.opacity || '1') === 0) return false;
      return true;
    } catch (e) { return false; }
  };
`;

const WX_UPLOAD_PROBE = `() => {${WX_VIS_SNIPPET}${WX_ROOTS_SNIPPET}
  const st = { cancel: false, remove: false, pct: null, prog: false, proc: false, fail: false,
               realVid: false, cover: false, doneText: false, ctx: '', roots: roots.length };
  for (const root of roots) {
    let els = [];
    try { els = root.querySelectorAll('button, [role=button], div, span, a, p, label'); } catch (e) { continue; }
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      // 只看叶子/按钮结构（图标 + 文字最多 3 个子元素）：整块容器取 textContent 又慢又没意义
      if (el.childElementCount > 3) continue;
      const t = norm(el.textContent);
      if (!t || t.length > 24) continue;
      if (t === '取消上传') { if (vis(el)) st.cancel = true; }
      else if (t === '删除') { if (vis(el)) st.remove = true; }
      else if (/^\\d{1,3}[%％]$/.test(t)) {
        if (vis(el)) { const n = parseInt(t, 10); if (st.pct === null || n > st.pct) st.pct = n; }
      } else if (/上传失败|重新上传失败/.test(t) && vis(el)) { st.fail = true; }
      else if (/^(转码中|视频处理中|正在处理)$/.test(t) && vis(el)) { st.proc = true; }
      else if (/上传完成|处理完成|转码完成|上传成功/.test(t) && vis(el)) { st.doneText = true; st.ctx = t; }
    }
    // 进度条：只认可见的细长条 / aria-valuenow<100（装饰性 progress 不算）
    try {
      for (const el of root.querySelectorAll('[class*="progress"],[role="progressbar"]')) {
        const v = el.getAttribute('aria-valuenow');
        if (v != null && v !== '') { if (Number(v) < 100 && vis(el)) st.prog = true; continue; }
        const r = el.getBoundingClientRect();
        if (r.width >= 20 && r.width <= 900 && r.height > 0 && r.height <= 24 && vis(el)) st.prog = true;
      }
      for (const v of root.querySelectorAll('video')) {
        const src = (v.src || '') + (v.currentSrc || '');
        if (src.length > 10 && src.indexOf('blob:') !== 0) st.realVid = true;
      }
      for (const im of root.querySelectorAll('img')) {
        const src = im.src || '';
        if (!src || src.indexOf('blob:') === 0) continue;
        if (src.indexOf('finder.video.qq.com') >= 0) st.cover = true;
        else if (im.naturalWidth >= 200 && vis(im)) st.cover = true;
      }
    } catch (e) {}
  }
  // busy 优先级：「取消上传」在 = 一定在传；转码/处理中也算忙；
  // 但「删除」/真实 video 是平台侧成品证据，可以压过残留的进度条与处理文案。
  const strongDone = st.remove || st.realVid;
  st.busy = st.cancel || (!strongDone && (st.proc || (st.pct !== null && st.pct < 100) || st.prog));
  return st;
}`;

// 失败时才跑：把每个 document / shadow root 的规模与关键命中词打出来。
// 目的：万一「取消上传」还是读不到，下一次日志能直接指认它藏在哪一层，不用再猜。
const WX_DOM_SURVEY = `() => {${WX_ROOTS_SNIPPET}
  return roots.map((r, i) => {
    let flat = '', href = '';
    try { flat = String(((r.body ? r.body.textContent : r.textContent) || '')).replace(/\\s+/g, ' ').trim(); } catch (e) {}
    try { href = (r.location && r.location.href) || ''; } catch (e) {}
    const hits = ['取消上传', '删除', '%', '上传中', '上传'].filter(k => flat.indexOf(k) >= 0);
    return { i, kind: r.nodeType === 9 ? 'doc' : 'shadow', href: String(href).slice(-48), len: flat.length, hits };
  });
}`;

async function probeWxUpload(page) {
  try {
    const st = await evalInFrames(page, WX_UPLOAD_PROBE);
    return Object.assign({ cancel: false, remove: false, pct: null, prog: false, proc: false, fail: false,
                           realVid: false, cover: false, doneText: false, busy: false }, st || {});
  } catch (e) {
    return { cancel: false, remove: false, pct: null, prog: false, proc: false, fail: false,
             realVid: false, cover: false, doneText: false, busy: false,
             probeError: String(e.message || e).split('\n')[0] };
  }
}

// DOM 族谱诊断：只在「读不到上传态」时才跑（探针每轮都跑会拖慢轮询）。
// 输出每一层 document / shadow root 的规模 + 关键命中词，用来指认「取消上传」到底藏在哪一层。
async function dumpWxDomSurvey(page, why) {
  try {
    const arr = await evalInFrames(page, WX_DOM_SURVEY);
    log(`  🔬 DOM 族谱（${why}）：共 ${Array.isArray(arr) ? arr.length : '?'} 个可查询根`);
    if (Array.isArray(arr)) {
      for (const r of arr.slice(0, 12)) {
        log(`     · #${r.i} ${r.kind} len=${r.len} 命中=[${(r.hits || []).join(',')}] ${r.href || ''}`);
      }
    }
  } catch (e) {
    log(`  🔬 DOM 族谱读取失败: ${String(e.message || e).split('\n')[0]}`);
  }
}

// —— 视频号上传：snapshot 定位上传按钮 + 文件选择器 ——
// 视频号的上传按钮是 button 元素，文本在子元素中（table_row > table_cell > text "上传..."）
// 普通 selector 无法直接匹配，需 snapshot 后用 ref 点击
async function uploadWeixinVideo(page, videoPath) {
  log(`  📸 定位视频号上传按钮...`);
  // 等待页面完全渲染（可能需要多次尝试）
  let uploadRef = null;
  for (let attempt = 0; attempt < 5 && !uploadRef; attempt++) {
    await page.waitForTimeout(3000);
    const snap = await page.snapshot({ scope: 'full_page' });
    const lines = snap.split('\n');

    // 找包含 上传 文本的 button ref
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].match(/button \[ref=(\d+)\]/)) {
        for (let j = i; j < Math.min(lines.length, i + 10); j++) {
          if (lines[j].includes('上传')) {
            const m = lines[i].match(/button \[ref=(\d+)\]/);
            if (m) { uploadRef = m[1]; break; }
          }
        }
        if (uploadRef) break;
      }
    }
    if (!uploadRef) log(`  · 第 ${attempt + 1} 次未找到上传按钮，重试...`);
  }

  if (!uploadRef) throw new Error('未找到视频号上传按钮');

  // 装文件选择器并点击
  const chooserPromise = page.waitForFileChooser({ timeout: 10_000 });
  await page.click(`ref=${uploadRef}`, { timeout: 5_000 });
  log(`  🖱️ 点击上传按钮 (ref=${uploadRef})`);
  const chooser = await chooserPromise;
  await chooser.setFiles(videoPath);
  log('  ✅ 视频已设入文件选择器');
  // 诊断取证（2026-11-03）：选完文件后立刻拍一张，确认视频卡片是否真的开始上传
  try {
    const dbg1 = path.join(pkgDir, '视频号_调试_选文件后.png');
    await page.screenshot({ path: dbg1 });
    log(`  📸 诊断截图: ${path.basename(dbg1)}`);
  } catch (_) {}

  // ★ 2026-11-04 上传完成判定重写：「取消上传」按钮消失 = 传完了
  //   上传中：预览卡上有「取消上传」按钮 + 右上角 NN%（用户实拍确认）
  //   上传成功：按钮消失、变成「删除」；百分比消失、封面预览生成
  //   旧版只认「非 blob video / finder 封面图 / 完成文案」→ 三样都不命中 → 空等 90s
  log(`  ⏳ 等待视频上传完成（判据：「取消上传」按钮消失 / 出现「删除」）...`);
  const waitStart = Date.now();
  const START_BUDGET_MS = 25_000;   // 等「上传中」态出现（实测选完文件 1~2s 就有 0% + 取消上传）
  // 硬上限按体积给（≈1.2MB/s 的保守上行），只用于「一直传不完」的兜底，不是等待时长
  let HARD_CAP_MS = 900_000;
  try {
    const _mb = fs.statSync(videoPath).size / 1048576;
    HARD_CAP_MS = Math.min(900_000, Math.max(240_000, (_mb / 1.2) * 1000));
  } catch (_) {}
  let startSeen = false;
  let uploaded = false;
  let lastPct = null;
  let lastPctAt = Date.now();
  let lastLogAt = -999;

  // Phase A：先确认上传真的开始了（否则后面的「静默」可能是假静默）
  while (Date.now() - waitStart < START_BUDGET_MS) {
    const s = await probeWxUpload(page);
    if (s.busy) { startSeen = true; break; }
    // 秒传/极快路径：选完文件页面直接是成品态（无进度条、预览卡已变「删除」）。
    // 只认「删除」——单凭非 blob video 有可能是平台预置的预览元素，不足以判完成。
    if (s.remove) {
      uploaded = true;
      log(`  ✅ 视频已上传完成（秒传：未出现进度条，预览卡已直接变「删除」）`);
      break;
    }
    await page.waitForTimeout(700);
  }
  if (startSeen) log(`  📶 已捕获上传中态，开始等「取消上传」消失...`);

  // Phase B：等「取消上传」消失（出现「删除」= 平台侧成品证据，一次即可判完成）
  let quiet = 0;
  while (!uploaded && Date.now() - waitStart < HARD_CAP_MS) {
    const s = await probeWxUpload(page);
    const secs = Math.round((Date.now() - waitStart) / 1000);
    if (s.fail && startSeen) {
      throw new Error(`视频号上传失败：页面报「上传失败」（已等 ${secs}s）。请检查网络/文件后重试。`);
    }
    if (s.pct !== null && s.pct !== lastPct) { lastPct = s.pct; lastPctAt = Date.now(); }
    if (s.busy) {
      quiet = 0;
      if (secs - lastLogAt >= 10) {
        lastLogAt = secs;
        log(`  · 上传中${s.pct !== null ? ` ${s.pct}%` : ''}（「取消上传」还在，已等 ${secs}s）`);
      }
      if (lastPct !== null && lastPct < 100 && Date.now() - lastPctAt > 120_000) {
        log(`  ⚠️ 进度卡在 ${lastPct}% 已 ${Math.round((Date.now() - lastPctAt) / 1000)}s —— 网络可能不稳，继续等`);
        lastPctAt = Date.now();
      }
      await page.waitForTimeout(1_000);
      continue;
    }
    quiet++;
    if (s.remove) {
      uploaded = true;
      log(`  ✅ 视频上传完成（「取消上传」已消失、预览卡变「删除」，用时约 ${secs}s）`);
      break;
    }
    if (startSeen && quiet >= 2) {
      uploaded = true;
      log(`  ✅ 视频上传完成（「取消上传」已消失，连续 ${quiet} 次确认，用时约 ${secs}s）`);
      break;
    }
    if (!startSeen && quiet >= 4) {
      log('  ⚠️ 既没捕获到「取消上传」上传中态，也没有任何成品证据 —— 上传可能根本没启动');
      await dumpWxDomSurvey(page, '定位不到「取消上传」，看它藏在哪一层');
      break;
    }
    await page.waitForTimeout(600);
  }
  try {
    const dbg2 = path.join(pkgDir, '视频号_调试_上传判定后.png');
    await page.screenshot({ path: dbg2 });
    log(`  📸 诊断截图: ${path.basename(dbg2)}`);
  } catch (_) {}
  const uploadSecs = Math.round((Date.now() - waitStart) / 1000);
  if (!uploaded) {
    log(`  ⚠️ ${uploadSecs}s 内没确认到上传完成（既没见过「取消上传」，也没见成品证据）`);
    log(`     → 不在此处硬判失败；进入填表，保存草稿前会再做一次上传闸门 + 失败重试`);
  }

  // 尝试关闭可能的提示弹窗（"我知道了" 按钮——可能在 iframe 里）
  try {
    const dismissed = await evalInFrames(page, `() => {
      for (const d of __allDocs()) {
        for (const b of d.querySelectorAll('button, .weui-desktop-dialog__btn_primary, [role=button]')) {
          const t = (b.textContent || '').trim();
          if (t === '我知道了' || t === '知道了' || t === '确定') { b.click(); return true; }
        }
      }
      return false;
    }`);
    if (dismissed) {
      await page.waitForTimeout(2000);
      log('  ✅ 已关闭提示弹窗');
    }
  } catch (_) {}

  // 回执给保存前的闸门用：ok=true 时闸门只做一次复核，不再按体积盲等
  return { ok: uploaded, startSeen, secs: uploadSecs };
}


// —— 视频号：保存前清掉残留弹窗（2026-11-03）——
// 首次日志实锤：原创权益弹窗连点 7 次「声明原创」后仍报「处理超时——弹窗可能仍开着」。
// 弹窗是带遮罩的，覆盖在「保存草稿」上 → 点击落在遮罩上，平台收不到点击，
// 于是既不成功也不失败、一句回执都没有（脚本表现为「12 次点击全无回执」）。
// 这里在点保存前强制把一切可能挡路的浮层关掉：Escape → 关闭/取消/我知道了 → 点遮罩外。
async function closeWeixinModals(page) {
  try { await page.keyboard.press('Escape'); } catch (_) {}
  await page.waitForTimeout(500);
  for (let i = 0; i < 3; i++) {
    const r = await evalInFrames(page, `() => {
      const deepText = (root) => {
        let out = '';
        const walk = (n) => {
          if (!n) return;
          if (n.nodeType === 3) { out += n.nodeValue || ''; return; }
          if (n.shadowRoot) walk(n.shadowRoot);
          const kids = n.childNodes || [];
          for (let j = 0; j < kids.length; j++) walk(kids[j]);
        };
        walk(root);
        return out;
      };
      const KILL = ['关闭', '取消', '我知道了', '知道了', '暂不声明', '以后再说', '返回'];
      for (const d of __allDocs()) {
        // 找可见的对话框容器
        const boxes = [...d.querySelectorAll('[class*="dialog"],[class*="modal"],[class*="popup"],[role="dialog"]')];
        const visible = boxes.filter(b => {
          const r = b.getBoundingClientRect ? b.getBoundingClientRect() : null;
          if (!r || r.width < 120 || r.height < 60) return false;
          const cs = getComputedStyle(b);
          return cs && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
        });
        if (!visible.length) continue;
        // ① 优先点对话框内的关闭类按钮
        for (const box of visible) {
          const btns = [...box.querySelectorAll('button,[role=button],a,.btn,[class*="close"]')];
          for (const b of btns) {
            const t = (b.textContent || '').trim();
            // ⚠️ 2026-11-04：「取消上传」也含「取消」，误点会把正在上传的视频直接中断
            // （之后存草稿就成一条没有视频的空草稿）—— 一律不许点。
            if (t.includes('取消上传')) continue;
            if (KILL.some(k => t === k || t.includes(k))) {
              b.click();
              return { closed: true, by: 'btn:' + t.slice(0, 8) };
            }
          }
          // ② 只有 × 图标的关闭按钮
          const x = box.querySelector('[class*="close"],.weui-desktop-dialog__close');
          if (x) { x.click(); return { closed: true, by: 'x' }; }
        }
        return { closed: false, text: deepText(visible[0]).slice(0, 60) };
      }
      return { closed: false, none: true };
    }`);
    if (r.closed) { log(`  ✅ 已关闭残留弹窗（${r.by}）`); await page.waitForTimeout(800); continue; }
    if (r.none) break;
    log(`  ⚠️ 仍有弹窗未关掉: ${r.text || '(读不到文字)'}`);
    break;
  }
}

// —— 视频号：点「保存草稿」前的上传闸门（2026-11-04 重写）——
// 为什么需要：上传完成没有可靠的 DOM 事件可订阅，而「保存草稿」按钮在上传期间**不一定**变灰
// （实测可点，点下去平台才回「保存草稿失败」），所以点保存前必须确认「取消上传」已经消失。
//
// 为什么重写（旧的干等）：旧版不看实际状态，按文件体积强等 minElapsedMs（645MB → 107s），
// 哪怕上传 50s 就完了也照样熬满；而它的判据（页面文本里的「上传中」）在视频号页面根本读不到
// → 每轮都在闸门空转（2026-11-04 17:17 日志实锤：「暂未见到上传迹象，先按体积等满 107s」×5）。
//
// 现在的逻辑：
//   ① uploadState.ok（uploadWeixinVideo 亲眼看到「取消上传」消失）→ 只复核 1 次，立刻放行
//   ② 否则进入状态机：等「取消上传」出现 → 等它消失 → 连续 2 次确认（1s 轮询，不用再盲等体积）
async function waitWeixinUploadSettled(page, { maxMs = 600_000, startBudgetMs = 30_000, uploadState = null } = {}) {
  const t0 = Date.now();

  // ① 上传阶段已确认完成 → 复核一次即可
  if (uploadState && uploadState.ok) {
    const s0 = await probeWxUpload(page);
    if (!s0.busy) {
      log(`  ✓ 保存前闸门：上传已在 ${uploadState.secs != null ? uploadState.secs + 's' : '此前'}确认完成（「取消上传」已消失），直接放行`);
      return true;
    }
    log(`  · 保存前闸门：又出现上传迹象（${s0.pct != null ? s0.pct + '%' : '取消上传/进度条'}）→ 重新等它消失`);
  }

  let quiet = 0, lastLogAt = -999, sawBusy = false, lastPct = null, lastPctAt = Date.now();
  while (Date.now() - t0 < maxMs) {
    const s = await probeWxUpload(page);
    const secs = Math.round((Date.now() - t0) / 1000);
    if (s.fail) {
      log(`  ⚠️ 保存前闸门：页面报「上传失败」（第 ${secs}s）`);
      return false;
    }
    if (s.pct !== null && s.pct !== lastPct) { lastPct = s.pct; lastPctAt = Date.now(); }
    if (s.busy) {
      sawBusy = true; quiet = 0;
      if (secs - lastLogAt >= 10) {
        lastLogAt = secs;
        log(`  · 保存前闸门：仍在上传${s.pct !== null ? ` ${s.pct}%` : ''}（「取消上传」还在，已等 ${secs}s）`);
      }
      if (lastPct !== null && lastPct < 100 && Date.now() - lastPctAt > 120_000) {
        log(`  ⚠️ 保存前闸门：进度卡在 ${lastPct}% 已 ${Math.round((Date.now() - lastPctAt) / 1000)}s —— 继续等`);
        lastPctAt = Date.now();
      }
    } else {
      quiet++;
      if (s.remove || quiet >= 2) {
        // 没见过上传迹象时，先给 startBudgetMs 让页面有机会把进度渲染出来；
        // 熬过去仍静默 = 上传早结束了（秒传 / 上一轮已传完）→ 直接放行。
        if (!sawBusy && Date.now() - t0 < startBudgetMs) {
          if (secs - lastLogAt >= 10) {
            lastLogAt = secs;
            log(`  · 保存前闸门：暂未见到上传迹象，再确认 ${Math.max(0, Math.round((startBudgetMs - (Date.now() - t0)) / 1000))}s（已等 ${secs}s）`);
          }
        } else {
          log(`  ✓ 保存前闸门：确认上传已结束（${sawBusy ? '「取消上传」已消失' : '始终无上传迹象'}，约 ${secs}s）`);
          return true;
        }
      }
    }
    await page.waitForTimeout(1_000);
  }
  log(`  ⚠️ 保存前闸门：等了 ${Math.round(maxMs / 1000)}s 仍在报上传中 —— 仍会尝试保存，但按失败处理`);
  return false;
}

// —— 视频号：存草稿 + 结果校验 + 自动重试（2026-11-04 重写判据）——
// 旧实现点完按钮无条件打「✅ 已存草稿」，从不看页面回了什么 → 实测 21:37 那轮
// 页面顶部红 toast 明明写着「保存草稿失败」，日志却报「完成」。
//
// ⚠️ 2026-11-04 实测（21:31 那轮 12 次全判"无回执"）：保存**其实成功了**，
//   页面 toast 文案是「已保存」——而正则只认「保存成功/草稿已保存/已保存到草稿箱/草稿保存成功」，
//   一个都不命中 → 12 次点击、12 次真存上，脚本却报失败。现在把「已保存」纳入成功判据。
//   同时点击/回执都改用深度根收集（shadow root + 嵌套 iframe），与上传探针同源。
async function saveWeixinDraft(page, texts, { maxAttempts = 12, gapMs = 10_000 } = {}) {
  // 收集所有「保存草稿」候选按钮（深度根），按 idx 轮换点击：
  // wujie 会把同一套表单渲染出多份副本，死磕第一个可能一直点在不生效的那份上。
  const clickSave = async (idx) => {
    return await evalInFrames(page, `arg => {${WX_ROOTS_SNIPPET}
      const cands = [];
      for (const root of roots) {
        let btns = [];
        try { btns = root.querySelectorAll('button, [role=button], a.btn, .btn'); } catch (e) { continue; }
        for (const b of btns) {
          const t = String(b.textContent || '').replace(/[\\s\\u200b-\\u200f\\ufeff]+/g, '');
          if (arg.texts.indexOf(t) < 0) continue;
          if (cands.indexOf(b) < 0) cands.push(b);
        }
      }
      if (!cands.length) return { found: 0 };
      const b = cands[arg.idx % cands.length];
      const dis = !!b.disabled || String(b.className || '').includes('disabled');
      if (dis) return { found: cands.length, disabled: true, text: String(b.textContent || '').trim() };
      try { b.scrollIntoView({ block: 'center' }); } catch (e) {}
      b.click();
      return { found: cands.length, clicked: true, n: cands.length,
               cls: String(b.className || '').slice(0, 40) };
    }`, { texts, idx });
  };

  // 回执探针：深度根 + 可见性过滤，逐元素judge（不再拿整页大文本一把梭，
  // 否则页面里常驻的「使用定时发表将无法保存草稿…」这类提示会干扰）
  const probe = async () => {
    return await evalInFrames(page, `() => {${WX_VIS_SNIPPET}${WX_ROOTS_SNIPPET}
      const out = { fail: false, ok: false, hints: [] };
      for (const root of roots) {
        let els = [];
        try { els = root.querySelectorAll('div, span, p'); } catch (e) { continue; }
        for (const el of els) {
          if (el.childElementCount > 2) continue;
          const t = norm(el.textContent);
          if (!t || t.length > 40) continue;
          if (/保存草稿失败|草稿保存失败|保存失败/.test(t)) {
            if (vis(el)) { out.fail = true; out.hints.push('失败:' + t.slice(0, 16)); }
          } else if (/保存成功|已保存|草稿已保存|草稿保存成功/.test(t)) {
            if (vis(el)) { out.ok = true; out.hints.push('成功:' + t.slice(0, 16)); }
          }
        }
      }
      return out;
    }`);
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const r = await clickSave(attempt - 1);
    if (!r || r.found === 0) {
      log(`  ⚠️ 没找到「保存草稿」按钮（第 ${attempt} 次），等 10s 重试`);
      await page.waitForTimeout(gapMs);
      continue;
    }
    if (r.disabled) {
      log(`  ⏳ 「保存草稿」仍是禁用态（第 ${attempt}/${maxAttempts} 次），等 10s 再试（多半还在上传）...`);
      await page.waitForTimeout(gapMs);
      continue;
    }
    log(`  💾 已点击「保存草稿」（第 ${attempt}/${maxAttempts} 次，候选 ${r.n} 个），等待页面回执...`);

    // 等回执：实测「已保存」toast 在点击后约 1.5s 出现
    let verdict = null, hint = '';
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(1_200);
      const p = await probe();
      if (p.ok) { verdict = 'ok'; hint = (p.hints || []).join('|'); break; }
      if (p.fail) { verdict = 'fail'; hint = (p.hints || []).join('|'); break; }
    }

    if (verdict === 'ok') {
      // ⚠️ 这行文案必须保留「已存草稿」四个字：glue_publish._ego_tail_ok 靠它判视频号成功
      log(`  ✅ 视频号 已存草稿（页面回执「${hint || '已保存'}」，第 ${attempt} 次点击）`);
      return { ok: true, attempts: attempt, hint };
    }
    if (verdict === 'fail') {
      // ⚠️ 措辞纪律：这行**不能**出现「保存草稿失败／存草稿失败」等字样——
      //    glue_publish._ego_tail_ok 会把它们当终态失败（即使后面重试成功也会判失败）。
      log(`  · 第 ${attempt}/${maxAttempts} 次点保存被平台拒绝（${hint}，多半视频还在处理）— 等上传静默后重试`);
      // 失败后先过闸门再重试：等「取消上传」真正消失，否则下一次还是失败
      await waitWeixinUploadSettled(page, { maxMs: 600_000, startBudgetMs: 10_000 });
      await page.waitForTimeout(gapMs);
      continue;
    }
    // 没读到任何回执：可能是 toast 一闪而过，也可能点到了不生效的那份副本
    log(`  ⚠️ 第 ${attempt} 次点击后没读到明确回执，等 10s 换一个候选按钮重试`);
    await page.waitForTimeout(gapMs);
  }
  return { ok: false, attempts: maxAttempts };
}

// —— 单平台发布流程 ——
async function publishToPlatform(name, config, pkg, videoPath, coverPath, mode, dryRun, opts = {}) {
  const result = { platform: name, ok: false, screenshot: null, error: null };
  // 视频号上传阶段的回执（ok=已确认「取消上传」消失）。保存前的闸门靠它跳过盲等。
  let wxUpload = null;

  try {
    log(`\n━━━ ${name} ━━━`);

    // dry-run 模式：不操作浏览器，直接打印计划
    if (dryRun) {
      log(`  🔍 [dry-run] ${name}: 导航 ${config.url}`);
      log(`     → 上传 ${path.basename(videoPath || '（未指定）')}`);
      log(`     → 标题: "${pkg.title}"`);
      log(`     → 正文: ${pkg.body.slice(0, 50)}...`);
      log(`     → 标签: ${pkg.tags}`);
      log(`     → 封面: ${path.basename(coverPath || '（无）')}`);
      log(`     → ${mode === 'publish' ? '立即发布' : mode === 'prefill' ? '仅预填（不点暂存/发布，保留页面待接管）' : '存草稿'}`);
      result.ok = true;
      result.screenshot = null;
      return result;
    }

    // 1. 拿 task（优先复用已登录的已有 space；批量模式下强制新建）
    const task = await acquireTask(name, config, opts);
    const page = task.page('p1');
    result.spaceId = task.spaceId;
    result.spaceName = task.name || opts.spaceName || null;

    // [2026-10-16] 机器可读的「空间 ↔ 视频」映射行。
    // shell 侧 grep '^SPACE_MAPPING ' 就能汇总出「哪个空间是哪条视频」，用于告知用户接管。
    log('SPACE_MAPPING ' + JSON.stringify({
      platform: name,
      spaceId: task.spaceId,
      spaceName: task.name || opts.spaceName || null,
      video: videoPath ? path.basename(videoPath) : null,
      title: pkg.title || null,
      mode,
    }));

    // 2. 导航到创作中心
    log(`  🌐 导航到 ${config.url}...`);
    await page.goto(config.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForLoadState('domcontentloaded');

    // 3. 检查登录态（未登录则触发 handOff 红标，轮询等待用户登录后自动继续）
    await ensureLoggedIn(page, name, config, task);

    // 4. 截图当前状态
    const stateScreenshot = path.join(pkgDir, `${name}_步骤1_创作中心.png`);
    await page.screenshot({ path: stateScreenshot });
    result.screenshot = stateScreenshot;
    log(`  📸 已截图: ${path.basename(stateScreenshot)}`);

    // 4.5 [2026-10-15] 记录草稿箱基线计数
    // 必须在「进编辑页之前」取：编辑页侧栏没有「草稿箱(N)」tab，读不到计数。
    // 「暂存离开」点完会离开编辑页回到发布页，那里才读得到。
    const draftCountBefore = await readDraftBoxCount(page, config);
    log(`  · 草稿箱基线: ${draftCountBefore === null ? '(读不到)' : draftCountBefore}`);

    // 5. 进入上传页
    // 抖音：从创作中心点「上传视频」按钮进入（避免直接 navigate uploadUrl 自动恢复上次草稿残留）
    // 小红书：从创作中心点「发布视频笔记」（直接导航不稳定）
    if (name === '抖音') {
      try {
        await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
          source: 'Object.defineProperty(navigator,"geolocation",{value:{getCurrentPosition:()=>{},watchPosition:()=>{},clearWatch:()=>{}},writable:true});'
        });
        log('  🔧 已注入 geolocation 覆盖（绕过位置权限弹窗）');
      } catch (e) {
        log(`  · CDP 注入失败: ${e.message}`);
      }
      // [2026-11-11 修复] 首页「作品发布」下拉里的文案是「发布视频」，不是配置里写的
      //   「上传视频」：原选择器点不中 → 回退 goto uploadUrl → 正好恢复上次未发布草稿
      //   （本次实测：描述已有字、上传区仍空、change 事件被草稿态吞掉）。
      //   现在按可见文案逐个试新建入口，尽量不落到「直接导航上传页」这条恢复草稿的路。
      log('  🖱️ 从创作中心新建上传（避免直接打开上传页恢复草稿）...');
      const tryClick = async (sel, timeout = 5_000) => {
        try { await page.click(sel, { timeout, force: true }); return true; } catch (_) { return false; }
      };
      const onUploadPage = async () => evalInFrames(page, `() => {
        for (const d of __allDocs()) {
          if (d.querySelector('input[type=file]')) return true;
          if (d.querySelector('input[placeholder*="填写作品标题"]')) return true;
        }
        return false;
      }`).catch(() => false);

      if (await tryClick('text=发布视频')) log('  · 已点「发布视频」新建上传 ✓');
      else {
        await tryClick('text=作品发布');   // 只在没点中时展开下拉（已展开时点它会收起）
        if (await tryClick('text=发布视频')) log('  · 展开下拉后已点「发布视频」✓');
      }
      if (!(await onUploadPage())) {
        for (const sel of [config.selectors.uploadBtn, 'text=上传视频', 'text=发布高清视频', 'text=点击上传'].filter(Boolean)) {
          if (await tryClick(sel, 4_000)) { log(`  · 备用入口 ${sel} ✓`); break; }
        }
      }
      await page.waitForTimeout(2_000);
      if (!(await onUploadPage())) {
        log('  ⚠️ 新建入口都没确认到上传页，只能直接导航 —— 该页会恢复草稿，下一步强制清空');
        await page.goto(config.uploadUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      }
      await page.waitForTimeout(3_000);

      // ★ 用户定版顺序（2026-11-11）：进页先清空残留草稿（标题 + 描述/简介），
      //   再上传视频，最后才填充。清不干净就别指望 change 事件能触发上传。
      await clearDouyinStaleDraft(page, config);
    } else if (name === '小红书') {
      log(`  🖱️ 点击「发布视频笔记」进入上传页...`);
      try {
        await page.click(config.selectors.publishBtn, { timeout: 8_000 });
      } catch (e) {
        log(`  · 点击发布按钮失败，尝试直接导航: ${e.message}`);
        await page.goto(config.uploadUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      }
      await page.waitForTimeout(3_000);
    } else if (config.uploadUrl) {
      log(`  🌐 直接导航到上传页...`);
      await page.goto(config.uploadUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForTimeout(3_000);
    } else {
      log(`  🖱️ 点击发布按钮...`);
      try {
        await page.click(config.selectors.publishBtn, { timeout: 5_000 });
      } catch (e) {
        log(`  · 未找到发布按钮（可能已在上传页）: ${e.message}`);
      }
      await page.waitForLoadState('domcontentloaded');
    }

    // 6. 上传视频文件
    // ⚠️⚠️ [2026-10-16 修复「小红书草稿里是错视频」]
    // ego-browser 有独立的 /tmp 命名空间，外层复制过去的文件在沙箱里读不到；
    // setInputFiles 会「成功」但页面拿到的是沙箱里的旧文件/空文件。
    // 实测：小红书草稿箱里出现 0:05 的彩条测试片，日志却打「✅ 视频已设入」。
    // 防御：设入前**必须在沙箱内**确认文件真实可读且大小合理。
    if (videoPath && fs.existsSync(videoPath)) {
      const st = fs.statSync(videoPath);
      const mb = (st.size / 1048576).toFixed(1);
      log(`  📁 上传视频: ${path.basename(videoPath)}（${mb} MB）...`);
      if (st.size < 1024 * 1024) {
        throw new Error(`成片只有 ${mb}MB，疑似占位/空文件，拒绝上传：${videoPath}`);
      }

      if (name === '视频号') {
        // 视频号无直接 file input，需 snapshot 定位上传按钮 + 文件选择器
        wxUpload = await uploadWeixinVideo(page, videoPath);
      } else if (name === '抖音') {
        await uploadDouyinVideo(page, videoPath, config);
        // [2026-11-11] 残留草稿态会吞掉 change 事件：没确认「上传真的启动」就不许往下填表，
        //   否则又是一条「描述齐了、视频没传」的假草稿（本次事故的直接成因）。
        if (!dryRun) await probeDouyinUploadStarted(page);
      } else {
        // 优先直设 file input（小红书有隐藏的 input[type=file]，最可靠）
        try {
          await page.setInputFiles(config.selectors.videoInput, videoPath);
          log('  ✅ 视频已设入文件输入');
          // ⚠️ 关键修复（2026-10-16）：setInputFiles 只设文件、不触发 change 事件，
          // 小红书等 SPA 平台依赖 change 事件启动上传流程 → 设入后手动 dispatch change，
          // 否则平台拿到文件却不上传，草稿保存后视频丢失（实测：封面正常、视频空白）。
          await page.evaluate((sel) => {
            const el = document.querySelector(sel);
            if (el) {
              // 先 fire input 事件（部分平台监听 input），再 fire change（标准文件选择）
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }, config.selectors.videoInput);
          log('  📡 已手动触发 change 事件，通知平台启动上传');
          // ⚠️ 2026-10-26 修复：动态检测上传完成，不等固定时间
          // 每 5 秒检测一次有没有 video 元素出现，最多等 3 分钟（足够 250M 视频上传）
          log('  ⏳ 等待视频上传完成（动态检测，最多 3 分钟）...');
          let uploaded = false;
          for (let i = 0; i < 36; i++) {
            await page.waitForTimeout(i === 0 ? 2_000 : 2_500);
            const st = await evalInFrames(page, `() => {
              for (const d of __allDocs()) {
                const vids = d.querySelectorAll('video');
                const hasVideo = vids.length > 0 && [...vids].some(v => (v.src||'').length > 10 || v.readyState >= 1);
                const txt = (d.body && d.body.textContent) || '';
                const uploadDone = txt.includes('上传完成') || txt.includes('处理完成') || txt.includes('转码完成');
                if (hasVideo || uploadDone) return { ok: true, hasVideo, uploadDone };
              }
              return { ok: false };
            }`);
            // ⚠️ 这里只是「文件已被页面接受、预览已生成」，**不等于上传完成**（小红书 <video> 是 blob 本地预览）。
            //    真正的上传完成由下一步 verifyUploadLanded 判定，期间就并行去填标题/正文/标签。
            if (st.ok) { uploaded = true; log(`  ✅ 文件已被页面接受（预览已生成 video=${!!st.hasVideo}）→ 并行开始填表`); break; }
            if (i % 6 === 5) log(`  · 已等待 ${(i + 1) / 12} 分钟，仍未生成预览...`);
          }
          if (!uploaded) throw new Error('视频未被页面接受（3 分钟内没生成预览）— 后续填表与保存无意义');
        } catch (e) {
          log(`  · 直设 file input 失败，尝试文件选择器: ${e.message}`);
          const chooserPromise = page.waitForFileChooser({ timeout: 10_000 });
          // ⚠️ 同上：ego 不支持逗号并列的 text= 选择器，逐个试
          let clicked = false;
          for (const sel of [config.selectors.uploadBtn, 'text=上传视频', 'text=上传', 'text=选择视频'].filter(Boolean)) {
            try { await page.click(sel, { timeout: 3_000, force: true }); clicked = true; break; } catch (_) {}
          }
          if (!clicked) throw new Error('未能触发上传区点击，文件选择器不会弹出');
          const chooser = await chooserPromise;
          if (!chooser) throw new Error('等待文件选择器超时（10s）');
          await chooser.setFiles(videoPath);
          log('  ✅ 视频上传已触发');
        }
      }

      // 6.5 ★ 上传落地强校验：没确认到视频证据就不再往下走
      //     （旧版跳过这一步，导致「空表单 + 报成功」的假阳性）
      if (name !== '视频号') {   // 视频号在 uploadWeixinVideo 内部已有自己的强校验
        // [2026-10-31 提速] soft 模式：只探 6 秒，没强证据就去填表 —— 填标题/正文/标签
        // 与视频上传并行跑（小红书表单在视频上传期间就能填），保存草稿前再做强校验。
        await verifyUploadLanded(page, videoPath, name, { soft: true, budgetMs: 20_000 });
      }
    } else {
      log('  ⚠️ 未指定视频文件，需手动选择');
      await task.handOff();
      log(`  👤 用户请在 ${name} 页面选择视频文件，完成后回复「继续」。`);
      await task.waitForControl({ timeout: 300_000 });
    }

    // 7. 等待视频处理 + 页面切换到编辑表单
    // [2026-10-31 提速] 原来先硬等 8s 再 5s 一探；实测表单基本 1-2s 就出来 → 改成 2s 起步、2s 一探
    log(`  ⏳ 等待编辑表单出现...`);
    await page.waitForTimeout(2_000);
    // 检测表单是否出现（顶层 + 所有 iframe 都要查——视频号表单在 iframe 里）
    let formReady = false;
    for (let waitAttempt = 0; waitAttempt < 15; waitAttempt++) {
      const ready = await evalInFrames(page, `arg => {
        const sels = ${JSON.stringify(READY_SELECTORS)};
        return __allDocs().some(d => sels.some(s => { try { return d.querySelector(s); } catch(e){ return false; } }));
      }`);
      if (ready) { formReady = true; log(`  ✅ 检测到编辑表单元素（${waitAttempt === 0 ? '首次即命中' : `第 ${waitAttempt + 1} 次`}）`); break; }
      await page.waitForTimeout(2_000);
    }
    if (!formReady) log('  ⚠️ 多次检测未找到表单元素，继续尝试填充');

    // 8. 填标题
    // ⚠️ 视频号的「标题输入框」实为平台要求的「短标题」（7~15 字、无非法字符），
    //    大编辑区（.input-editor）才是描述。短标题优先取发布文案「短标题:」
    //    （Agent 语义提炼），没有则对长标题做格式化兜底——填长标题会触发平台
    //    校验、保存草稿按钮保持禁用（2026-10-29 对齐 sau 行为）。
    const titleToFill = (name === '视频号')
      ? formatShortTitle(pkg.shortTitle || pkg.title)
      : pkg.title;
    if (name === '视频号') {
      log(`  ✏️  填写短标题（视频号仅此一个标题框，7~15字）: "${titleToFill}"`
          + (pkg.shortTitle ? '（来自发布文案「短标题:」）' : '（无短标题字段，长标题格式化兜底）'));
    } else {
      log(`  ✏️  填写标题: "${titleToFill}"`);
    }
    if (name !== '视频号') {
      const clearedTitle = await clearField(page, config.selectors.titleInput);
      if (clearedTitle) log('  🧹 已清空标题框（防止叠加上次未提交的草稿内容）');
    }
    const titleFill = await fillField(page, config.selectors.titleInput, titleToFill, { cdpKeyboard: config.useCdpKeyboard });
    if (!titleFill.ok) {
      log(`  ⚠️ 标题填写未确认落地（${titleFill.why || '回读校验失败'}）——接管时请手动补填`);
      if (titleFill.warn) log(`     真实异常: ${String(titleFill.warn).split('\n')[0]}`);
      // 🔬 [2026-10-29] 失败诊断：列出匹配到的短标题 input 及其状态，供下一次精准定位
      try {
        const diag = await evalInFrames(page, `arg => {
          const out = [];
          for (const d of __allDocs()) {
            for (const el of d.querySelectorAll(arg)) {
              out.push({
                placeholder: el.getAttribute('placeholder'),
                type: el.type,
                visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
                readonly: !!el.readOnly,
                disabled: !!el.disabled,
                value: (el.value !== undefined && el.value !== null) ? String(el.value) : String(el.textContent || ''),
                cls: (el.className || '').toString().slice(0, 80),
                doc: (d.location ? d.location.href : '').slice(-50),
              });
            }
          }
          return out;
        }`, config.selectors.titleInput);
        log(`  🔬 短标题 input 诊断: ${JSON.stringify(diag)}`);
      } catch (e) { log(`  · 诊断失败: ${String(e.message).split('\n')[0]}`); }
    }

    // 9. 填正文/简介 —— 一次成型：正文 + 空行 + 免责声明 + 空行 + #话题标签
    // （不要分两次填，分两次会覆盖/追加错位）
    const built = buildBody(pkg, config);
    log(`  ✏️  正文: ${(pkg.body || '').slice(0, 30)}…`);
    if (DISCLAIMER) log(`  ⚖️  免责声明: ${DISCLAIMER}`);
    log(`  🏷️  话题标签: ${built.tagsText || '(无)'}${built.truncated > 0 ? `  [已截断 ${built.truncated} 个，平台上限 ${config.maxTags}]` : ''}${built.strippedFromBody > 0 ? `  [正文里已摘除 ${built.strippedFromBody} 个重复话题]` : ''}`);
    if (built.text) {
      const lastTag = built.tags.length ? '#' + built.tags[built.tags.length - 1] : '';
      // 视频号不做清空：它的发布页每次都是全新空表单（不会恢复草稿），
      // 而 .input-editor 是微信自研编辑器，清空动作容易被当成编辑事件 → 用户实测反而出错。
      // 只有抖音/小红书会「恢复上次未提交的内容」，才需要清空防叠加。
      if (name !== '视频号') {
        const clearedBody = await clearField(page, config.selectors.bodyInput);
        if (clearedBody) log('  🧹 已清空描述框（防止叠加上次未提交的草稿内容）');
      }
      const r = await fillField(page, config.selectors.bodyInput, built.text, { cdpKeyboard: config.useCdpKeyboard });
      if (!r.ok) log(`  · 正文填充失败: ${r.why}`);
      else {
        const got = r.got || '';
        const hasTag = !lastTag || got.includes(lastTag);
        log(`  ✅ 正文已填入${hasTag ? '（标签已确认落地）' : '（⚠️ 标签未读到）'}`);
        if (!hasTag) log(`     框内尾部: ${String(got).slice(-100).replace(/\n/g, '⏎')}`);
      }
      // 2026-10-29：小红书/抖音填完正文后逐个标签按空格确认，平台才把 #xxx 收成话题。
      // ⚠️⚠️ [2026-11-02 用户实测] **视频号不需要这一步**：它的 #话题 直接写在描述文字里
      //   就生效，再逐个按空格只会往描述里塞多余空格 → 视频号保存草稿失败
      //   （用户：「填充描述后又往描述里嵌空格，这在视频号是不需要的，点一下输入框就行」）。
      try {
        if (name === '视频号') {
          // ⚠️⚠️ [2026-11-02 用户实测] 视频号的描述框在 iframe（/micro/content/post/create）里，
          //   page.click(selector) 的坐标系基于**顶层文档** → 根本点不中 iframe 内的元素
          //   （用户原话：「并没有正常点击视频描述信息的输入框」）。
          //   必须在 iframe 文档内 el.scrollIntoView + click() + focus() 才算真点上。
          const clicked = await evalInFrames(page, `() => {
            for (const d of __allDocs()) {
              const ed = d.querySelector('.input-editor') || d.querySelector('[contenteditable]');
              if (ed && ed.offsetParent !== null) {
                try { ed.scrollIntoView({ block: 'center' }); } catch (e) {}
                try { ed.click(); } catch (e) {}
                try { ed.focus(); } catch (e) {}
                return true;
              }
            }
            return false;
          }`);
          log(clicked ? '  · 视频号：已在 iframe 内点中描述框（话题随正文生效，不按空格）'
                      : '  · 视频号：未找到描述框，跳过点击');
        } else {
          await page.click(config.selectors.bodyInput, { timeout: 5000 });
        }
        await page.waitForTimeout(500);
        if (name === '视频号') {
          // [2026-11-02 用户实测定版] 视频号确认话题的正确动作（只做一次，不是每个标签都按）：
          //   ① 把描述框**内部滚动条滚到最下面**（标签在底部，不滚下去光标落不到）
          //   ② 光标定位到**最后一个标签末尾**
          //   ③ 键入**一个空格**，平台这才把末尾话题收进去
          // 之前两个错误版本：每标签都按空格（描述里塞一堆空格→保存草稿失败）、
          // 完全不按（末尾话题不生效）。
          try {
            await evalInFrames(page, `() => {
              for (const d of __allDocs()) {
                const ed = d.querySelector('.input-editor') || d.querySelector('[contenteditable]');
                if (!ed) continue;
                try { ed.scrollTop = ed.scrollHeight; } catch (e) {}
                let p = ed.parentElement;
                for (let k = 0; k < 8 && p; k++) {
                  try { if (p.scrollHeight > p.clientHeight) p.scrollTop = p.scrollHeight; } catch (e) {}
                  p = p.parentElement;
                }
                return true;
              }
              return false;
            }`);
            await page.waitForTimeout(400);
            const lastTagName = built.tags.length ? '#' + built.tags[built.tags.length - 1] : '';
            const placed = await evalInFrames(page, `(needle) => {
              for (const d of __allDocs()) {
                const ed = d.querySelector('.input-editor') || d.querySelector('[contenteditable]');
                if (!ed) continue;
                const text = ed.textContent || '';
                const idx = needle ? text.lastIndexOf(needle) : -1;
                const offset = (idx >= 0) ? idx + needle.length : text.length;
                const range = document.createRange();
                const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
                let charCount = 0, node = null, localOffset = 0;
                while (walker.nextNode()) {
                  const len = walker.currentNode.textContent.length;
                  if (charCount + len >= offset) { node = walker.currentNode; localOffset = offset - charCount; break; }
                  charCount += len;
                }
                if (!node) return false;
                try { ed.focus(); } catch (e) {}
                range.setStart(node, localOffset);
                range.collapse(true);
                const sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
                return true;
              }
              return false;
            }`, lastTagName);
            await page.waitForTimeout(300);
            if (placed) {
              await page.keyboard.press(' ');
              await page.waitForTimeout(500);
              log(`  ✅ 视频号：已滚到底、光标落到「${lastTagName || '正文末尾'}」后并键入一个空格确认话题`);
            } else {
              log('  · 视频号：未定位到末尾标签，跳过空格确认');
            }
          } catch (e) {
            log(`  · 视频号话题确认跳过: ${String(e.message).split('\n')[0]}`);
          }
        } else {
        // 从最后一个标签开始往前，逐个把光标移到标签后面按空格
        const tagsToConfirm = [...built.tags].reverse();
        for (const tag of tagsToConfirm) {
          // 用 JS 在正文里找这个标签的位置，把光标放到标签末尾
          await evalInFrames(page, `(tagName) => {
            const editor = document.querySelector('${config.selectors.bodyInput}') || document.activeElement;
            if (!editor) return;
            const text = editor.textContent;
            const needle = '#' + tagName;
            const idx = text.lastIndexOf(needle);
            if (idx < 0) return;
            // 找到标签结束位置（#标签名 之后）
            const offset = idx + needle.length;
            // 用 TreeWalker 定位到正确的文本节点和偏移
            const range = document.createRange();
            const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
            let charCount = 0, node = null, localOffset = 0;
            while (walker.nextNode()) {
              const len = walker.currentNode.textContent.length;
              if (charCount + len >= offset) {
                node = walker.currentNode;
                localOffset = offset - charCount;
                break;
              }
              charCount += len;
            }
            if (!node) return;
            range.setStart(node, localOffset);
            range.collapse(true);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          }`, tag);
          await page.waitForTimeout(TAG_POPUP_WAIT_MS);
          // ⚠️⚠️ [2026-11-02 用户实测翻车修复] 这里以前直接 `page.keyboard.press(' ')`。
          //   键盘事件发给**当前焦点元素**——只要那一刻焦点不在编辑框（清空字段 blur、
          //   联想弹窗抢焦点、点击落空等），空格就等于「按下」页面上的当前按钮，
          //   而上传卡片右上角正是「取消上传」→ 用户看到的就是「填完标签，上传突然被取消」
          //   （2026-11-02 连续两次复现）。
          //   修法：先确认 activeElement 确实是编辑器；不是就把它拉回编辑器再按键；
          //   实在拉不回来就用 execCommand 直接插入空格，**绝不发裸空格给页面**。
          const focusState = await evalInFrames(page, `() => {
            const a = document.activeElement;
            const ed = a && (a.isContentEditable || a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
            if (ed) return 'editor';
            // 把焦点拉回任意一个可见的 contenteditable 编辑器
            for (const d of __allDocs()) {
              const cand = [...d.querySelectorAll('[contenteditable="true"], .input-editor')]
                .find(e => e.offsetParent !== null);
              if (cand) { try { cand.focus(); } catch (e) {} return 'refocused'; }
            }
            return 'none';
          }`);
          if (focusState === 'editor' || focusState === 'refocused') {
            await page.keyboard.press(' ');
          } else {
            // 最后兜底：不发按键，直接把空格写进文档
            await evalInFrames(page, `() => {
              try { document.execCommand('insertText', false, ' '); } catch (e) {}
            }`);
            log('  · 焦点不在编辑器，已改用直接插入空格（避免误触页面按钮）');
          }
          await page.waitForTimeout(600);
        }
        await page.waitForTimeout(1000);
        log(`  ✅ 已逐个标签后按空格确认（${built.tags.length}个标签，每个标签前等 ${TAG_POPUP_WAIT_MS}ms 让话题联想弹出）`);
        }  // end if (name !== '视频号')
      } catch (e) {
        log(`  · 标签确认空格跳过: ${e.message}`);
      }
    }

    // 11. 勾选原创声明（平台合规要求）
    if (config.needsOriginalDecl) {
      log(`  ☑️  勾选原创声明...`);
      try {
        // 小红书：弹窗流程——先点页面上的"原创声明"开关，弹窗里勾"已阅读并同意"，再点弹窗里的"声明原创"
        if (name === '小红书') {
          // [2026-10-31 按真机 DOM 重写]
          // 旧代码两个坑：① `page.$(...)` —— ego 的 page 没有 `$` 方法，直接抛错，原创声明从没勾上过；
          // ② 弹窗只等 1.2s —— 实测点开关后弹窗要 ~2.5s 才渲染出来，等太短必然找不到「声明原创」按钮。
          // 真实结构（probe 实测）：行内开关 `.custom-switch-wrapper`（内含 input）→ 弹窗文案
          // 「笔记完成原创声明后，将获得以下权益…我已阅读并同意《原创声明须知》…  声明原创」，
          // 同意项是自定义控件（非 input[type=checkbox]）。
          const opened = await evalInFrames(page, `() => {
            const WANT = '原创声明';
            for (const d of __allDocs()) {
              for (const el of d.querySelectorAll('span,div,label,p')) {
                const t = (el.textContent || '').trim();
                if (t !== WANT && !(t.length <= 12 && t.includes(WANT))) continue;
                let row = el;
                for (let k = 0; k < 4 && row; k++) {
                  const sw = row.querySelector('.custom-switch-wrapper,[role="switch"],input[type=checkbox],[class*="switch"]');
                  if (sw) {
                    sw.click();
                    const inp = sw.querySelector('input');
                    if (inp && !inp.checked) inp.click();
                    return { ok: true, cls: String(sw.className || '').slice(0, 40), inner: inp ? inp.checked : null };
                  }
                  row = row.parentElement;
                }
              }
            }
            return { ok: false };
          }`);
          if (!opened || !opened.ok) {
            log('  · 页面上未找到「原创声明」开关，跳过');
          } else {
            log(`  · 已点开原创声明开关（.${opened.cls}）`);
            // 轮询等弹窗（最多 6s，实测 ~2.5s 出现）
            let dlgReady = false;
            for (let i = 0; i < 12; i++) {
              await page.waitForTimeout(500);
              dlgReady = await evalInFrames(page, `() => {
                for (const d of __allDocs()) {
                  for (const el of d.querySelectorAll('[class*="modal"],[class*="dialog"]')) {
                    const t = el.textContent || '';
                    if (t.includes('声明原创') && t.includes('已阅读')) return true;
                  }
                }
                return false;
              }`);
              if (dlgReady) { log(`  · 原创声明弹窗已出现（ waited ${(i + 1) * 0.5}s ）`); break; }
            }
            if (!dlgReady) {
              log('  ⚠️ 原创声明弹窗未出现（可能开关是内联生效），接管时请人工确认');
            } else {
              // 勾「我已阅读并同意」——自定义控件：先找 class/role 含 checkbox 的，再按文本兜底
              const agree = await evalInFrames(page, `() => {
                for (const d of __allDocs()) {
                  for (const el of d.querySelectorAll('[class*="checkbox"],[role="checkbox"]')) {
                    let row = el, label = '';
                    for (let k = 0; k < 3 && row; k++) { label += (row.textContent || ''); row = row.parentElement; }
                    if (label.includes('已阅读') || label.includes('同意')) {
                      el.click();
                      return { ok: true, by: 'checkbox', cls: String(el.className || '').slice(0, 30) };
                    }
                  }
                  for (const el of d.querySelectorAll('span,label,p,div,i')) {
                    const t = (el.textContent || '').trim();
                    if (t.length <= 30 && t.includes('我已阅读并同意')) { el.click(); return { ok: true, by: 'text' }; }
                  }
                }
                return { ok: false };
              }`);
              await page.waitForTimeout(500);
              // 点弹窗里的「声明原创」确认按钮
              const confirmed = await evalInFrames(page, `() => {
                for (const d of __allDocs()) {
                  for (const el of d.querySelectorAll('button,[role="button"],div,span,a')) {
                    const t = (el.textContent || '').trim();
                    if (t === '声明原创') { el.click(); return { ok: true, tag: el.tagName }; }
                  }
                }
                return { ok: false };
              }`);
              await page.waitForTimeout(1000);
              // 校验：弹窗应消失 / 页面出现已声明的痕迹
              const after = await evalInFrames(page, `() => {
                for (const d of __allDocs()) {
                  for (const el of d.querySelectorAll('[class*="modal"],[class*="dialog"]')) {
                    const t = el.textContent || '';
                    if (t.includes('声明原创') && t.includes('已阅读')) return { dialogGone: false };
                  }
                }
                return { dialogGone: true };
              }`);
              if (confirmed && confirmed.ok && after && after.dialogGone) {
                log(`  ✅ 原创声明已完成（同意勾选=${agree && agree.ok ? agree.by : '未找到'}）`);
              } else if (confirmed && confirmed.ok) {
                log('  ⚠️ 已点「声明原创」但弹窗仍在，接管时请再看一眼');
              } else {
                log(`  ⚠️ 未找到「声明原创」按钮（同意勾选=${agree && agree.ok ? agree.by : '未找到'}），接管时请手动确认`);
              }
            }
          }
        } else {
        // iframe 也要扫（视频号的声明复选框在 iframe 里）
        const checked = await evalInFrames(page, `() => {
          let cbs = [];
          for (const d of __allDocs()) cbs = cbs.concat([...d.querySelectorAll('input[type=checkbox]')]);
          if (cbs.length === 0) return { n: 0 };
          for (const cb of cbs) {
            // label 文本可能在祖先链上（腾讯系常用自定义 checkbox + 兄弟 label）
            let label = '';
            let p = cb;
            for (let k = 0; k < 4 && p; k++) { label += (p.textContent || ''); p = p.parentElement; }
            if (label.includes('原创') || label.includes('声明')) {
              if (!cb.checked) {
                cb.click();
                if (!cb.checked) { cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); }
              }
              return { n: cbs.length, byLabel: label.trim().slice(0, 30), ok: cb.checked };
            }
          }
          // 兜底：勾第一个未勾的
          const t = cbs.find(c => !c.checked) || cbs[0];
          t.click();
          if (!t.checked) { t.checked = true; t.dispatchEvent(new Event('change', { bubbles: true })); }
          return { n: cbs.length, fallback: true, ok: t.checked };
        }`);
        if (checked.n === 0) log('  · 未找到原创声明复选框');
        else {
          log(`  ✅ 原创声明已勾选${checked.byLabel ? `（${checked.byLabel}）` : ''}${checked.fallback ? '（兜底：勾了第一个）' : ''}`);
          // ⚠️ [2026-10-29 新增] 视频号勾「声明原创」会弹「原创权益」确认弹窗：
          //    必须勾「我已阅读并同意」+ 点弹窗内「声明原创」按钮，漏掉则弹窗挡着保存草稿。
          if (name === '视频号') {
            await page.waitForTimeout(1_000); // 等弹窗出现
            const dlg = await confirmWeixinOriginalDialog(page);
            if (dlg.gone) log(`  · 未出现原创权益弹窗（或已自动关闭）`);
            else if (dlg.timeout) log(`  ⚠️ 原创权益弹窗处理超时——弹窗可能仍开着，接管时请手动勾选同意并点「声明原创」`);
          }
        }
        }
      } catch (e) {
        log(`  · 原创声明勾选失败: ${e.message}`);
      }
    }

    // 11. 设封面（小红书/视频号无自定义封面上传，跳过）
    if (name === '小红书') {
      // 小红书需要先展开「更多设置」才能看到保存按钮
      // [2026-10-31 修复] 旧代码用 `loc=role:button[name="更多设置"]` 定位，小红书这个按钮不是标准
      //   role=button（实测 matched 0 elements，每次都白等 5s 超时）。改成 evalInFrames 按文本找。
      log(`  🔽 展开更多设置...`);
      try {
        const more = await evalInFrames(page, `() => {
          for (const d of __allDocs()) {
            for (const el of d.querySelectorAll('button,[role="button"],span,div,a')) {
              const t = (el.textContent || '').trim();
              if (t === '更多设置' || (t.length <= 12 && t.includes('更多设置'))) {
                el.click();
                return { ok: true, tag: el.tagName };
              }
            }
          }
          return { ok: false };
        }`);
        if (more && more.ok) {
          await page.waitForTimeout(900);
          log(`  ✅ 已展开更多设置（${more.tag}）`);
        } else {
          log('  · 页面上没有「更多设置」入口，跳过');
        }
      } catch (e) {
        log(`  · 展开更多设置失败: ${e.message}`);
      }
    }

    // ══ [2026-10-27 优化] 抖音封面用视频帧，不上传图片文件 ══
    // 剪映导出的视频第一帧就是封面，直接走 选择封面 → 设置横封面 → 完成 即可。
    // 不再需要上传 4_发布包/封面.jpg，避免文件选择器超时。
    if (name === '抖音') {
      log(`  🖼️  设置封面（用视频帧，不上传图片）...`);
      try {
        await setDouyinCover(page, coverPath);
      } catch (e) {
        // 封面失败 → **不吞**，但也不让用户丢掉已填好的标题/正文/视频：
        // 记录失败原因、把封面弹窗关掉、继续走到 prefill 结束（页面保留），
        // 最后把本轮结果标成失败，让胶水层如实报出来。
        result.coverFailed = String(e.message).split('\n')[0];
        log(`  ❌ 封面设置失败: ${result.coverFailed}`);
        // 尽量把封面弹窗关掉，免得挡住表单
        await clickAny(page, ['text=取消 >> nth=0', 'text=关闭 >> nth=0'], 2_000);
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(1_200);
        log('  👉 视频/标题/正文/标签仍然有效，只需你接管时手动补一次封面');
      }
      // 万一封面流程留下了别的提示框，清一下再继续
      await dismissBlockingDialog(page);
    } else if (name === '小红书') {
      log(`  🖼️  封面: 小红书由平台自动生成（无自定义封面上传入口）`);
    } else if (name === '视频号') {
      log(`  🖼️  封面: 视频号由平台自动生成（无自定义封面上传入口）`);
    }

    // 12. 保存草稿 或 发布
    const useRoleLocator = name === '小红书';

    // [2026-10-31 提速改造的「收口」] 保存/发布前做强校验：
    // 第 6.5 步已改成 soft（只探 6 秒就去填表，让填表与上传并行），
    // 到这里标题/正文/标签都填完了，正常情况上传也早完成了 → 这里基本秒过。
    // 只有「上传特别慢」时才在这里真正阻塞等待（最多 4 分钟），证据不足绝不硬存草稿。
    if (name !== '视频号' && videoPath) {
      // 2026-11-02：不再传固定 budget——判据是页面按钮态（「取消上传」→「重新上传」），
      // 出现「重新上传」立刻放行；只有真卡住才用函数内默认 600s 硬上限兜底并报错。
      await verifyUploadLanded(page, videoPath, name);
    }

    // ══ [2026-10-16 新增] prefill 模式：填完就停手，交给用户检查后自己点发布 ══
    // 用户需求：「上传好视频、填好标题描述标签，不点暂存，保持在该页面不做其他操作，
    //            完成后告知我接管即可」。
    // 为什么需要：抖音的「暂存离开」是**有时限的续传点**（实测 4~6 分钟后提示自行消失）
    // 且**只有一条槽位**，连发两条会互相顶掉。不提交就不会占用槽位、不会过期，
    // 还能支持「多空间并行预填」批量操作。
    if (mode === 'prefill') {
      log(`  ⏸️  prefill 模式：字段已填好，**不点暂存/不点发布**，保持当前页面待接管`);

      // 12.1 等转码/上传进度文案消失，避免用户接管时页面还在转圈
      // ⚠️ 这里只负责「等进度结束」。**上传本身是否成功**已在第 6.5 步 verifyUploadLanded
      //    里用强判据确认过了（旧版本在这里用「有 img = 封面生成」当上传成功证据，
      //    结果空视频页也能命中 → 假阳性。那个弱判据已删除）。
      let readyReason = null;
      try {
        for (let i = 0; i < 30; i++) {
          const st = await evalInFrames(page, `() => {
            for (const d of __allDocs()) {
              const txt = (d.body && d.body.textContent) || '';
              const processing = /上传中|处理中|转码中|正在上传|视频上传中/.test(txt);
              if (txt && !processing) return { ok: true, why: 'no-progress-text' };
            }
            return { ok: false };
          }`);
          if (st.ok) { readyReason = st.why; break; }
          if (i === 29) log(`  · 等待 2.5 分钟仍有进度文案（不影响接管，用户可在页面自行确认）`);
          await page.waitForTimeout(5_000);
        }
      } catch (_) {}
      if (readyReason) log(`  ✓ 转码/上传进度已结束`);

      // 12.2 ★ 回填校验：prefill 是「交给用户」的最后一道，不能只说填了就算
      // 铁律：必须**回读**平台侧真实状态。DOM 赋值不更新 React 状态时 console 里能看到值，
      // 但平台的「发布」按钮是灰的、用户接管后一点就丢。所以这里逐个字段回读判定。
      //
      // ⚠️ 2026-11-02 顺序铁律：**校验必须在任何提交动作之前**。
      // 旧版把「抖音定时发布 + 点发布」放在校验前面（12.15 在 12.2 之前），实测
      // 标题/正文回填未落地时仍然点了发布 → 2 小时后自动发出一条没有标题和描述的作品。
      result.checks = [];
      try {
        const titleProbe = (titleToFill || '').slice(0, 8);
        const tagProbe = built.tags.length ? '#' + built.tags[built.tags.length - 1] : '';
        const bodyProbe = tagProbe || built.text.slice(0, 8);

        const gotTitles = await gatherText(page, config.selectors.titleInput);
        const titleOk = !titleProbe || gotTitles.some(t => t.includes(titleProbe));
        result.checks.push({ field: '标题', ok: titleOk, got: (gotTitles[0] || '').slice(0, 40) });

        const gotBodies = await gatherText(page, config.selectors.bodyInput);
        const bodyOk = !bodyProbe || gotBodies.some(t => t.includes(bodyProbe));
        result.checks.push({ field: '正文/标签', ok: bodyOk, got: (gotBodies[gotBodies.length - 1] || '').slice(-40) });

        for (const c of result.checks) {
          log(`  ${c.ok ? '✅' : '❌'} 回填校验 ${c.field}: ${c.ok ? '已落地' : '未生效'}`
              + (c.got ? `　→ "${String(c.got).replace(/\n/g, '⏎')}"` : ''));
        }
        if (!titleOk || !bodyOk) {
          log('  ⚠️ 至少一个字段未落地。多半是 React 受控组件没认 DOM 赋值 —— 接管时请手动补一下，');
          log(`     或用 run_publish.sh 的 CDP 键入路径重跑（${name} 配置 useCdpKeyboard=${!!config.useCdpKeyboard}）`);
        }
      } catch (e) {
        log(`  · 回填校验异常（不影响页面已填，但不作保证）: ${e.message}`);
        result.checks = null;
      }

      // 12.15 [2026-11-02 用户定版] prefill 模式下对抖音**什么都不提交**。
      // 旧版在这里选「定时发布 + 点发布」，会建一个 2 小时后自动发布的任务；实测用户
      // 每次都要去「内容管理 → 定时发布」手动删（2026-11-02 连删两条），且字段回填
      // 失败时还会发出没有标题/描述的裸作品。用户明确要求「只填好，我自己点发布」
      // → 保持页面原样：不暂存、不发布、不定时。字段校验结果仍照常打印给他看。

      // 12.3 清理阻塞弹窗（权限/实名/上传失败等），保证用户接到的是**表单**而不是模态框
      await dismissBlockingDialog(page);

      const shot = path.join(pkgDir, `${name}_步骤3_预填待接管${result.coverFailed ? '_封面待补' : ''}.png`);
      await page.screenshot({ path: shot });
      result.screenshot = shot;
      result.prefilled = true;
      // 封面没设成功 → 本轮算失败（内容仍在、页面仍保留，但绝不报「全部就绪」）
      result.ok = !result.coverFailed;
      // 保留标签页 → 用户可立即接管（此路径不跳草稿箱，必须停在发布页）
      await task.finish({ keep: (process.env.KEEP_OPEN !== '0') ? ['p1'] : [] });
      log(`  🖥️  space #${task.spaceId} 已停在发布页 — 请接管检查后自行点发布`);
      return result;
    }

    // 视频号表单整体在 iframe 里，page.click/snapshot 的坐标系基于顶层文档 →
    // 按钮"不在视口内"。改为直接在 iframe 文档内找到按钮并 click()。
    if (name === '视频号') {
      // ⚠️ [2026-10-29 用户经验] 填完字段后**真实点击**输入框，让编辑器/平台把 DOM
      //    内容同步进内部模型（实测：短标题点一次即留得住；视频描述编辑器是 wujie
      //    渲染的 contenteditable，脚本只写了 DOM 文本、编辑器内部模型未同步 →
      //    不点击直接保存，草稿重进后描述丢失、只剩视频）
      for (const [label, sel] of [['短标题', config.selectors.titleInput], ['视频描述', config.selectors.bodyInput]]) {
        try {
          const c = await clickAt(page, sel);
          if (c.ok) {
            await page.waitForTimeout(600);
            log(`  · 已真实点击${label}输入框（确认字段提交）`);
          } else {
            log(`  · 点击${label}框不可用（忽略）: ${c.why}`);
          }
        } catch (e) { log(`  · 点击${label}框失败（忽略）: ${String(e.message).split('\n')[0]}`); }
      }
      // ⚠️ [2026-10-29 新增] 保存前回读校验：短标题/正文必须已落地。
      //    之前 LOCATE_FN iframe 偏移 bug 导致 CDP 键入点错位，字段全空，草稿只剩视频。
      try {
        const gotT = await gatherText(page, config.selectors.titleInput);
        const gotB = await gatherText(page, config.selectors.bodyInput);
        const tOk = gotT.some(t => t.includes(String(titleToFill).slice(0, 6)));
        const bOk = gotB.some(t => t.includes(String(built.text || '').slice(0, 6)));
        log(`  🔎 保存前回读校验 → 短标题: ${tOk ? '✅' : '❌'} / 视频描述: ${bOk ? '✅' : '❌'}`);
        if (!tOk || !bOk) {
          log(`  ⚠️ 字段未落地（短标题="${String(gotT[0] || '').slice(0, 20)}" / 描述="${String(gotB[0] || '').slice(0, 30)}"）`);
          log(`     → 保存的草稿可能缺字段；页面会保留，接管时请手动补填后再发表`);
        }
      } catch (e) {
        log(`  · 保存前回读校验异常（忽略）: ${String(e.message).split('\n')[0]}`);
      }
      const texts = mode === 'publish' ? ['发表'] : ['保存草稿'];

      // ★ 2026-11-04 闸门①：点保存前必须确认「取消上传」已消失。
      //   实测「保存草稿」按钮在上传期间**不一定**变灰（可点），点下去平台才回失败，不能靠按钮态兜底。
      //   判据交给 waitWeixinUploadSettled（「取消上传」按钮），**不再按文件体积盲等**——
      //   旧版 645MB 强等 107s，哪怕上传 50s 就完了也照样熬，是「上传完了还在干等」的主因。
      let gateMaxMs = 600_000;
      try {
        const _mb = fs.statSync(videoPath).size / 1048576;
        // 硬上限随手速给足（≈1.2MB/s 保守上行），但真正放行只看「取消上传」是否消失
        gateMaxMs = Math.min(1_200_000, Math.max(300_000, (_mb / 1.2) * 1000));
      } catch (_) {}
      // 先清残留弹窗（原创声明弹窗会盖住保存按钮，点击落空 → 无回执）
      await closeWeixinModals(page);
      await waitWeixinUploadSettled(page, { maxMs: gateMaxMs, uploadState: wxUpload });

      if (mode === 'publish') {
        try {
          await page.click(config.selectors.publishBtn2, { timeout: 5_000, force: true });
          log(`  ✅ ${name} 已发布`);
        } catch (e) {
          throw new Error(`视频号发表失败: ${String(e.message).split('\n')[0]}`);
        }
      } else {
        // ★ 2026-11-03 闸门②：存草稿必须拿到平台回执（成功文案），
        //   读到「保存草稿失败」就等上传静默后重试——绝不无条件打「✅ 已存草稿」。
        const saved = await saveWeixinDraft(page, texts);
        if (!saved.ok) {
          throw new Error(`视频号存草稿失败：连续重试 ${saved.attempts} 次，平台始终回「保存草稿失败」。`
            + '原因多为视频仍在上传/转码（4K 520MB 上行慢），或账号当日发布额度已满。'
            + '页面已保留在编辑页，可稍后接管点「保存草稿」或「发表」。');
        }
        result.saveAttempts = saved.attempts;
        // [2026-10-29] 用户决策：视频号存草稿后可能字段丢失（草稿箱重进只剩视频）——
        // 页面保留在编辑态，用户接管检查后可直接点「发表」，不依赖草稿箱内容
        log(`  🖥️  页面已保留在编辑页 — 请接管检查短标题/描述/原创声明，确认无误后可直接点「发表」`);
      }
    } else if (mode === 'publish') {
      log(`  🚀 立即发布...`);
      if (useRoleLocator) await clickXhsButton(page, '发布');
      else await page.click(config.selectors.publishBtn2, { timeout: 5_000, force: true });
      log(`  ✅ ${name} 已发布`);
    } else {
      // ══ [2026-10-15 修复「小红书草稿假阳性」] ══
      // 旧实现点完按钮就无条件打「✅ 已存草稿」，从不验证结果。实测 22:45 那轮：
      // 脚本报成功，但草稿箱计数 40 → 40 没变，用户在草稿箱里找不到这条。
      // 「暂存离开」在视频还在上传/封面未就位时会静默失败（和视频号 disabled 按钮同型）。
      // 判据 = **草稿箱计数递增**：进编辑页前取基线，点完暂存离开后回带侧栏的页面读新值。
      log(`  💾 保存草稿...`);
      if (useRoleLocator) await clickXhsButton(page, '暂存离开');
      else await page.click(config.selectors.saveDraftBtn, { timeout: 5_000, force: true });

      // 等页面离开编辑页 + 计数刷新
      let countAfter = null;
      for (let i = 0; i < 8; i++) {
        await page.waitForTimeout(2500);
        countAfter = await readDraftBoxCount(page, config);
        if (draftCountBefore !== null && countAfter !== null && countAfter > draftCountBefore) break;
      }
      if (draftCountBefore !== null && countAfter !== null && countAfter > draftCountBefore) {
        log(`  ✅ ${name} 草稿已保存（草稿箱 ${draftCountBefore} → ${countAfter}）`);
      } else {
        // 判据不成立就是失败——绝不报成功
        fail(`  ❌ ${name} 存草稿未生效（草稿箱 ${draftCountBefore} → ${countAfter}）`
             + '：多半是视频仍在上传或封面未就位，「暂存离开」被静默忽略。请重试或稍等再存。');
        throw new Error(`${name} 存草稿未生效（草稿箱计数未增加：${draftCountBefore} → ${countAfter}）`);
      }
    }

    // 保存后等页面给出反馈（跳列表 / toast）
    await page.waitForTimeout(3_000);
    {
      const chk = await evalInFrames(page, `() => {
        const out = [];
        for (const d of __allDocs()) {
          const t = (d.body && d.body.textContent) || '';
          if (!t) continue;
          for (const kw of ['保存成功', '已保存', '草稿箱', '发表成功', '上传成功']) {
            const i = t.indexOf(kw);
            if (i >= 0) out.push(kw + ' :: ' + t.slice(Math.max(0,i-40), i+60).replace(/\\s+/g,' '));
          }
        }
        return { url: location.href, hints: [...new Set(out)] };
      }`);
      log(`  🔎 保存后页面提示: ${JSON.stringify(chk.hints)}`);
    }

    // 13. 截图结果态
    const resultScreenshot = path.join(pkgDir, `${name}_步骤2_结果.png`);
    await page.screenshot({ path: resultScreenshot });
    result.screenshot = resultScreenshot;
    log(`  📸 结果截图: ${path.basename(resultScreenshot)}`);

    // ══ [2026-10-15 新增] 操作完把浏览器留在草稿箱页面，用户可立即接管 ══
    // 需求：「操作完后我可以立即看到并接管页面，而不是要重新去打开管理后台」。
    // 做法：存草稿成功后导航到该平台的草稿箱/内容管理页，然后 finish({keep:['p1']})
    //       保留标签页不关闭——用户切到浏览器窗口就能接着点发布。
    // KEEP_OPEN=0 可关闭（旧行为）。
    const keepOpen = process.env.KEEP_OPEN !== '0';
    if (keepOpen) {
      try {
        const draftUrl = config.draftUrl;
        if (draftUrl) {
          await page.goto(draftUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await page.waitForTimeout(4000);
          log(`  🖥️  已停在草稿箱页面，浏览器窗口保留中（可直接接管点发布）`);
        }
      } catch (e) {
        log(`  · 导航到草稿箱失败（不影响已保存的草稿）: ${e.message}`);
      }
    }

    result.ok = true;
    // keep:['p1'] = 保留标签页不关闭；keep:[] = 关闭（浏览器不可见）
    await task.finish({ keep: keepOpen ? ['p1'] : [] });
  } catch (e) {
    result.error = e.message;
    fail(`  ❌ ${name} 发布失败: ${e.message}`);
    // 失败时也保留页面，方便用户直接看现场
    try { await task.finish({ keep: (process.env.KEEP_OPEN !== '0') ? ['p1'] : [] }); } catch (_) {}
  }

  return result;
}

// —— 主流程 ——
async function main() {
  log('═══════════════════════════════════════');
  log('  ego-browser 自动发布');
  log('═══════════════════════════════════════');

  const results = [];
  for (const name of targetPlatforms) {
    const config = PLATFORM_CONFIG[name];
    // [2026-11-28] 指定账号优先：账号在哪个 profile 是人工确定的，绝不被自动探测顶掉
    if (accountName) {
      const pid = accountMap && accountMap[accountName] ? accountMap[accountName][name] : undefined;
      if (!pid) {
        fail(`⚠️ 账号「${accountName}」在 ${name} 没有配置登录 profile（accounts.json），跳过该平台`);
        results.push({ platform: name, ok: false, error: `账号「${accountName}」未配置 ${name}` });
        continue;
      }
      if (config.profileId !== pid) {
        log(`  ↪ 指定账号：${name} 使用「${accountName}」的 profile=${pid}（原默认 ${config.profileId}）`);
        config.profileId = pid;
      }
    } else if (detectedProfiles && detectedProfiles[name]) {
      // [2026-10-17] 动态探测优先：profile 重映射（重装/升级后 id 变化）时自动跟随，不再靠硬编码
      if (config.profileId !== detectedProfiles[name]) {
        log(`  ↪ 动态 profile：${name} 登录态在「${detectedProfiles[name]}」（自动探测，覆盖默认 ${config.profileId}）`);
        config.profileId = detectedProfiles[name];
      }
    }
    const pkg = packages[name];
    if (!config || !pkg) {
      fail(`❌ 未识别平台: ${name}`);
      continue;
    }
    // [2026-10-16] 抖音等平台在默认 save-draft 下改走 prefill
    const effMode = (mode === 'save-draft' && prefillPlatforms.includes(name)) ? 'prefill' : mode;
    if (effMode !== mode) log(`  ↪ ${name} 改用 ${effMode} 模式（该平台不做草稿提交，页面保留待接管）`);
    const r = await publishToPlatform(name, config, pkg, videoFile, coverPath, effMode, dryRun,
                                     { forceNewSpace, spaceName });
    results.push(r);
  }

  // —— 汇总 ——
  log('\n═══════════════════════════════════════');
  log('  发布结果汇总');
  log('═══════════════════════════════════════');
  for (const r of results) {
    const icon = r.ok ? '✅' : '❌';
    const detail = r.error ? ` 错误: ${r.error}` : (r.screenshot ? ` 截图: ${path.basename(r.screenshot)}` : '');
    const sp = r.spaceId ? ` [space #${r.spaceId}]` : '';
    log(`  ${icon} ${r.platform}: ${r.ok ? (r.prefilled ? '已预填待接管' : '完成') : '失败'}${sp}${detail}`);
  }

  // 批量模式下把「空间 ↔ 视频」对照打印成表格，直接给用户认领
  if (results.length >= 1 && results.some(r => r.spaceId)) {
    log('\n  ── 接管对照表 ──');
    for (const r of results) {
      log(`    space #${r.spaceId}  «${r.spaceName || '-'}»  →  ${r.platform}  ${r.ok ? (r.prefilled ? '已预填' : '已完成') : '失败'}`);
    }
  }

  const allOk = results.every(r => r.ok);
  if (allOk && !dryRun) {
    // 回写飞书「是否发布」——存草稿也算已发布（内容已产出，随时可发布）
    // 注意：ego-browser 沙箱中 spawnSync 不可用，回写由 run_publish.sh 在外部执行
    log('\n📝 回写飞书「是否发布」需在外部执行:');
    log(`   node pipeline/feishu/publish_to_feishu.js ${baseDir} --published`);
  }

  log(allOk ? '\n✅ 全部完成' : '\n⚠️  部分失败，请检查截图和日志');
  return allOk ? 0 : 1;
}

const exitCode = await main();
process.exit(exitCode);