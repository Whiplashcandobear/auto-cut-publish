#!/usr/bin/env node
/**
 * bgm_lib.js —— BGM 曲库的唯一读取入口（2026-11-09）
 *
 * 打包（build_review_bundle）和出片（apply_review）都从这里取曲子，避免两处各写一套
 * 路径/随机规则，最后对不上。曲库本体在 <SKILL>/bgm/library.json（build_library.py 生成）。
 *
 * 约定：
 *   - state.bgm 存的是曲库 id（如 'warm-piano'）或 'random'（交给出片端随机）
 *   - 成片用的是 bgm/library/<id>.mp3（整轨，-18 LUFS 归一过）
 *   - 服务器只放 bgm/preview/<id>.mp3（45s 试听），不参与出片
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const SKILL_DIR = path.resolve(__dirname, '..', '..');
const BGM_DIR = path.join(SKILL_DIR, 'bgm');
const LIB_FILE = path.join(BGM_DIR, 'library.json');
const LIB_DIR = path.join(BGM_DIR, 'library');
const RECENT_FILE = path.join(os.homedir(), '.koubo', 'bgm_recent.json');
const FALLBACK_FILE = path.join(BGM_DIR, 'bgm_feng_cure_trimmed.mp3');
const DEFAULT_VOLUME = 0.158;

function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}
function writeJSON(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
}

/** 曲库：{ tracks:[…], byId:Map, defaultVolume } —— 缺 library.json 时返回空库（调用方走兜底） */
function loadLibrary() {
  const lib = readJSON(LIB_FILE, null);
  const tracks = (lib && Array.isArray(lib.tracks)) ? lib.tracks.filter(t => t && t.id) : [];
  const byId = new Map(tracks.map(t => [t.id, t]));
  return { tracks, byId, defaultVolume: (lib && lib.defaultVolume) || DEFAULT_VOLUME };
}

/** id → 轨道（不存在返回 null） */
function find(id) {
  if (!id || typeof id !== 'string') return null;
  return loadLibrary().byId.get(id) || null;
}

/** 曲库里可用的整轨绝对路径；文件不在磁盘上就返回 null（防止 manifest 与文件脱节） */
function fileOf(track) {
  if (!track) return null;
  const p = path.join(LIB_DIR, track.file || `${track.id}.mp3`);
  return fs.existsSync(p) ? p : null;
}

function recentIds() {
  const r = readJSON(RECENT_FILE, []);
  return Array.isArray(r) ? r.filter(x => typeof x === 'string') : [];
}

function rememberRecent(id, keep) {
  if (!id) return;
  const list = recentIds().filter(x => x !== id);
  list.push(id);
  writeJSON(RECENT_FILE, list.slice(-Math.max(2, keep || 6)));
}

/**
 * 随机挑一条，避开最近用过的（默认最近 3 条）。
 * 目的不是"绝对不同"，而是别让连着的三条片子听同一个 BGM。
 */
function pickRandom({ avoid } = {}) {
  const { tracks } = loadLibrary();
  const usable = tracks.filter(t => fileOf(t));
  if (!usable.length) return null;
  const avoidSet = new Set((avoid || recentIds().slice(-3)));
  const pool = usable.filter(t => !avoidSet.has(t.id));
  const list = pool.length ? pool : usable;
  const t = list[Math.floor(Math.random() * list.length)];
  return t;
}

/**
 * 把「页面/ bundle 给的 bgm 值」解析成实际要用的曲子。
 * 空值 / 'random' / 库里已下架的 id → 随机挑一条（并记进最近用过）。
 * 返回 { id, track, file, volume, reason }
 */
function resolveChoice(choice) {
  const lib = loadLibrary();
  if (choice && choice !== 'random') {
    const t = lib.byId.get(choice);
    const f = fileOf(t);
    if (t && f) {
      return { id: t.id, track: t, file: f, volume: t.volume || lib.defaultVolume, reason: 'page' };
    }
  }
  const t = pickRandom();
  if (!t) return { id: null, track: null, file: null, volume: lib.defaultVolume, reason: 'empty-library' };
  rememberRecent(t.id);
  return {
    id: t.id, track: t, file: fileOf(t), volume: t.volume || lib.defaultVolume,
    reason: (choice && choice !== 'random') ? 'missing-fallback' : 'random',
  };
}

/** 兜底：曲库整目录缺失时，退回老的单曲，保证出片不会因为 BGM 缺失直接失败 */
function legacyFile() {
  return fs.existsSync(FALLBACK_FILE) ? FALLBACK_FILE : null;
}

module.exports = {
  BGM_DIR, LIB_FILE, LIB_DIR, DEFAULT_VOLUME,
  loadLibrary, find, fileOf, pickRandom, resolveChoice, recentIds, rememberRecent, legacyFile,
};
