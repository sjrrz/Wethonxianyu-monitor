'use strict';
/* ============================================================================
 * src/storage.cjs —— 日志、原子 JSON 持久化、发布时间解析、列表归档与垃圾清理
 * ----------------------------------------------------------------------------
 * 从 monitor.cjs 纯搬家拆出（逻辑与原版 100% 一致），便于独立单测与长期维护。
 * ========================================================================== */

const fs = require('fs');
const path = require('path');

const now = () => new Date().toLocaleString('zh-CN');

/* 【2026-11-29 原子写盘】先写同目录 .tmp 再 rename 替换目标文件，防止断电/强杀把 JSON 截断写坏。
   Windows 下若目标文件偶发被杀毒软件短暂占用导致 renameSync 抛错，删掉临时文件并退回直写兜底。 */
function atomicWriteFileSync(f, text) {
  const tmp = f + '.tmp.' + process.pid + '.' + Date.now();
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, f);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    fs.writeFileSync(f, text);
  }
}

/* ===== 发布时间字符串：统一格式 + 容错解析 =====
   生成时补零（fmtPublishAt），解析时手工拆（parsePublishAt），
   避免 V8 对中文非补零日期 "2026/10/8 12:35:08" 解析成 NaN。 */
function pad2n(n) { n = Number(n) || 0; return (n < 10 ? '0' : '') + n; }

function fmtPublishAt(ms) {
  const t = Number(ms);
  if (!isFinite(t) || t <= 0) return '';
  const d = new Date(t);
  if (!isFinite(d.getTime())) return '';
  return d.getFullYear() + '/' + pad2n(d.getMonth() + 1) + '/' + pad2n(d.getDate())
    + ' ' + pad2n(d.getHours()) + ':' + pad2n(d.getMinutes()) + ':' + pad2n(d.getSeconds());
}

/* 容错解析：支持 2026/10/8 12:35:08 · 2026-10-08T12:35:08 · ISO · 纯时间戳。 */
function parsePublishAt(s) {
  if (s == null || s === '') return NaN;
  if (typeof s === 'number') return isFinite(s) ? s : NaN;
  const str = String(s).trim();
  /* 带 Z 或带 ±HH:MM 时区偏移的（ISO / RFC3339）必须交给 Date.parse */
  if (/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(str)) {
    const tz = Date.parse(str);
    if (isFinite(tz)) return tz;
  }
  const m = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(str);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
    const t = d.getTime();
    if (isFinite(t) && d.getDate() === Number(m[3])) return t; /* getDate 回读校验，防 2/30 溢出 */
    if (Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31) return NaN;
  }
  const t = Date.parse(str);
  return isFinite(t) ? t : NaN;
}

/* 取一条命中的"发布时间毫秒数"，永远返回数字（拿不到返回 0）。 */
function publishMsOf(h) {
  if (!h) return 0;
  const a = Number(h.publishTime || 0);
  if (isFinite(a) && a > 0) return a;
  const b = Number(h.publishTimeAdjusted || 0);
  if (isFinite(b) && b > 0) return b;
  const c = parsePublishAt(h.publishAt);
  return isFinite(c) && c > 0 ? c : 0;
}

/* 命中的入库时间，统一换算成毫秒数。 */
function hitFoundMs(h) {
  if (!h) return 0;
  const v = h.foundAt;
  if (typeof v === 'number' && isFinite(v)) return v;
  const t = parsePublishAt(v);
  if (isFinite(t)) return t;
  const p = Number(h.publishTime || 0);
  if (isFinite(p) && p > 0) return p;
  const p2 = parsePublishAt(h.publishAt);
  return isFinite(p2) ? p2 : 0;
}

function createStorage(opts) {
  const o = opts || {};
  const DATA = o.dataDir;
  const LOGF = o.logFile || path.join(DATA, 'monitor.log');
  const OVERFLOWF = o.overflowFile || path.join(DATA, 'hits-overflow.json');
  const LOG_MAX = Number(o.logMaxBytes) || (5 * 1024 * 1024);
  const LOG_ROTATE_EVERY = Number(o.logRotateEvery) || 400;
  const SILENT_CONSOLE = !!o.silentConsole;

  let __logN = 0;
  function __logRotate() {
    try {
      const st = fs.statSync(LOGF);
      if (st.size < LOG_MAX) return;
      const bak = LOGF + '.1';
      try { if (fs.existsSync(bak)) fs.unlinkSync(bak); } catch (e) {}
      fs.renameSync(LOGF, bak);
    } catch (e) {}
  }

  function log(...a) {
    const l = '[' + now() + '] ' + a.join(' ');
    if (!SILENT_CONSOLE) console.log(l);
    try {
      /* 必须先判断轮转再 append，避免 rename 把刚写的行搬走导致瞬间 ENOENT */
      if (++__logN >= LOG_ROTATE_EVERY) { __logN = 0; __logRotate(); }
      fs.appendFileSync(LOGF, l + '\r\n');
    } catch (e) {}
  }

  /* 读 JSON：剥 UTF-8 BOM；主文件损坏时自动尝试从 .bak 兜底恢复。 */
  const readJSON = (f, d) => {
    const parseFile = (fp) => {
      let s = fs.readFileSync(fp, 'utf8');
      if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
      return JSON.parse(s);
    };
    try {
      return parseFile(f);
    } catch (e) {
      try {
        if (fs.existsSync(f) && fs.statSync(f).size > 2) {
          const bak = f + '.bak';
          if (fs.existsSync(bak) && fs.statSync(bak).size > 2) {
            try {
              const rec = parseFile(bak);
              log('⚠ 主文件损坏，已自动从 .bak 恢复: ' + path.basename(f) + ' —— ' + String(e.message).slice(0, 90));
              return rec;
            } catch (_) {}
          }
          log('⚠ 读取失败，已退回默认值: ' + path.basename(f) + ' —— ' + String(e.message).slice(0, 110));
        }
      } catch (e2) {}
      return d;
    }
  };

  /* 写 JSON：先留一份 .bak 再原子覆盖。 */
  const writeJSON = (f, v) => {
    try {
      try { if (fs.existsSync(f) && fs.statSync(f).size > 2) fs.copyFileSync(f, f + '.bak'); } catch (e2) {}
      atomicWriteFileSync(f, JSON.stringify(v, null, 2));
    } catch (e) { log('写文件失败', f, e.message); }
  };

  /* hits 上限 3000：超出部分按 itemId 去重累积到 data/hits-overflow.json */
  function capHits(list, why) {
    if (!Array.isArray(list)) return [];
    if (list.length <= 3000) return list;
    const keep = list.slice(0, 3000);
    const spill = list.slice(3000);
    try {
      let ov = [];
      try { ov = JSON.parse(fs.readFileSync(OVERFLOWF, 'utf8')); } catch (e) { ov = []; }
      if (!Array.isArray(ov)) ov = [];
      const have = {}; ov.forEach(function (x) { if (x && x.itemId) have[x.itemId] = 1; });
      const add = [];
      spill.forEach(function (x) { if (x && x.itemId && !have[x.itemId]) { have[x.itemId] = 1; add.push(x); } });
      if (add.length) {
        ov = ov.concat(add);
        if (ov.length > 20000) ov = ov.slice(ov.length - 20000);
        writeJSON(OVERFLOWF, ov);
      }
      log('⚠ 命中列表已满（上限 3000）：' + (why || '本轮') + ' 挤出 ' + spill.length + ' 条，已归档到 data/hits-overflow.json（累计 ' + ov.length + ' 条）');
    } catch (e) { log('⚠ 命中列表已满，挤出 ' + spill.length + ' 条但归档失败：' + e.message); }
    return keep;
  }

  /* 定期清理浏览器 Code Cache（超出 80MB 时只删文件不删目录） */
  function sweepCodeCache(why, limitBytes) {
    const LIMIT = Number(limitBytes) || (80 * 1024 * 1024);
    const cc = path.join(DATA, 'browser-profile', 'Default', 'Code Cache');
    let total = 0, files = [];
    (function walk(d) {
      let es; try { es = fs.readdirSync(d); } catch (e) { return; }
      for (const e of es) {
        const f = path.join(d, e);
        let s; try { s = fs.lstatSync(f); } catch (err) { continue; }
        if (s.isDirectory()) { walk(f); }
        else { total += s.size; files.push(f); }
      }
    })(cc);
    if (total < LIMIT) return 0;
    let n = 0, bytes = 0;
    for (const f of files) {
      try { const s = fs.statSync(f); fs.unlinkSync(f); n++; bytes += s.size; } catch (e) {}
    }
    if (n) log('🧹 Code Cache 清理（' + why + '）：删掉 ' + n + ' 个文件 / ' + (bytes / 1048576).toFixed(1) + ' MB（原 ' + (total / 1048576).toFixed(1) + ' MB）');
    return n;
  }

  /* data 目录垃圾清理：归档快照只留最新 1 份；7 天前过期 .bak 清掉，保留 seller-blocklist.json.bak */
  function sweepDataJunk(why) {
    const KEEP = 1;
    const BAK_DAYS = 7;
    const NEVER = ['seller-blocklist.json.bak'];
    let nFiles = 0, bytes = 0;
    try {
      const arcs = fs.readdirSync(DATA).filter(function (n) { return /^hits\.before-.*\.json$/.test(n); });
      if (arcs.length > KEEP) {
        const list = arcs.map(function (n) {
          const f = path.join(DATA, n);
          let t = 0, s = 0;
          try { const st = fs.statSync(f); t = st.mtimeMs; s = st.size; } catch (e) { return null; }
          return { f: f, n: n, t: t, s: s };
        }).filter(Boolean).sort(function (a, b) { return b.t - a.t; });
        for (let i = KEEP; i < list.length; i++) {
          try { fs.unlinkSync(list[i].f); nFiles++; bytes += list[i].s; } catch (e) {}
        }
      }
    } catch (e) {}
    try {
      const cut = Date.now() - BAK_DAYS * 86400000;
      for (const n of fs.readdirSync(DATA)) {
        if (!/\.bak$/.test(n)) continue;
        if (NEVER.indexOf(n) >= 0) continue;
        const f = path.join(DATA, n);
        let st; try { st = fs.statSync(f); } catch (e) { continue; }
        if (!st.isFile() || st.mtimeMs >= cut) continue;
        try { fs.unlinkSync(f); nFiles++; bytes += st.size; } catch (e) {}
      }
    } catch (e) {}
    if (nFiles) log('🧹 data 目录清理（' + why + '）：删掉 ' + nFiles + ' 个过期文件 / ' + (bytes / 1048576).toFixed(2) + ' MB（归档快照只留最新 ' + KEEP + ' 份，' + BAK_DAYS + ' 天前的 .bak 清掉）');
    return nFiles;
  }

  return {
    now,
    log,
    atomicWriteFileSync,
    readJSON,
    writeJSON,
    pad2n,
    fmtPublishAt,
    parsePublishAt,
    publishMsOf,
    hitFoundMs,
    capHits,
    sweepCodeCache,
    sweepDataJunk,
    OVERFLOWF
  };
}

module.exports = {
  createStorage,
  now,
  atomicWriteFileSync,
  pad2n,
  fmtPublishAt,
  parsePublishAt,
  publishMsOf,
  hitFoundMs
};
