'use strict';
/* ============================================================================
 * src/browser.cjs —— 浏览器会话、Cookie、独立扫码登录、单页排队锁、搜索与详情抓取
 * ----------------------------------------------------------------------------
 * 从 monitor.cjs 纯搬家拆出（逻辑与原版 100% 一致），纯工具函数可直接单元测试。
 * ========================================================================== */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn: spawnAsync, execSync } = require('child_process');

const md5 = (s) => crypto.createHash('md5').update(String(s)).digest('hex');

/* 取签名 token（_m_h5_tk）按域名优选：精确 goofish 域优先，避免拿错 .taobao.com 的同名 cookie */
function goofishTokenOf(list) {
  const arr = Array.isArray(list) ? list : [];
  const tk = arr.filter(function (c) { return c && c.name === '_m_h5_tk'; });
  if (!tk.length) return '';
  const score = function (c) {
    const d = String(c.domain || '').toLowerCase();
    if (d === 'www.goofish.com') return 0;
    if (d === 'goofish.com' || d === '.goofish.com') return 1;
    if (d.indexOf('goofish') >= 0) return 2;
    if (d.indexOf('taobao') >= 0 || d.indexOf('tmall') >= 0 || d.indexOf('alicdn') >= 0) return 9;
    return 5;
  };
  tk.sort(function (a, b) { return score(a) - score(b); });
  return String(tk[0].value || '').split('_')[0];
}

function goofishTokenRaw(list) {
  const arr = Array.isArray(list) ? list : [];
  const tk = arr.filter(function (c) { return c && c.name === '_m_h5_tk'; });
  if (!tk.length) return '';
  tk.sort(function (a, b) {
    return (String(a.domain || '').indexOf('goofish') >= 0 ? 0 : 9) - (String(b.domain || '').indexOf('goofish') >= 0 ? 0 : 9);
  });
  return String(tk[0].value || '');
}

/* 浏览器单页异步串行互斥锁（顶层入口排队，防止 scanOnce / filtertree / diag / sellerProfile 撞车） */
function createPageLock() {
  let chain = Promise.resolve();
  let owner = '';
  function withPageLock(label, fn) {
    const prev = chain;
    let release = null;
    const gate = new Promise(function (r) { release = r; });
    chain = prev.then(function () { return gate; }, function () { return gate; });
    return prev.then(function () {
      owner = String(label || '');
      return Promise.resolve().then(fn);
    }).finally(function () {
      if (owner === String(label || '')) owner = '';
      try { release(); } catch (e) {}
    });
  }
  withPageLock.owner = () => owner;
  return withPageLock;
}

/* 登录状态细节提取（纯读取 cookie 列表） */
function loginDetailOf(all) {
  const pick = function (n) { return (all || []).find(function (x) { return x.name === n; }) || null; };
  const daysOf = function (c) {
    if (!c) return null;
    const e = Number(c.expires);
    if (!isFinite(e) || e <= 0) return null;
    return Math.max(0, Math.round((e * 1000 - Date.now()) / 8640000) / 10);
  };
  const hoursOf = function (c) {
    if (!c) return null;
    const e = Number(c.expires);
    if (!isFinite(e) || e <= 0) return null;
    return Math.max(0, Math.round((e * 1000 - Date.now()) / 360000) / 10);
  };
  let nick = '';
  const tk = pick('tracknick');
  if (tk) nick = String(tk.value || '');
  const sd = pick('last_u_xianyu_xianyu_sdkSilent') || pick('last_u_xianyu_web');
  if (sd) {
    const raw = String(sd.value || '');
    const tryParse = function (s) { try { const j = JSON.parse(s); return (j && j.loginId) ? String(j.loginId) : ''; } catch (e) { return ''; } };
    let got = tryParse(raw);
    if (!got) { try { got = tryParse(Buffer.from(raw, 'base64').toString('utf8')); } catch (e) {} }
    if (!got) { try { got = tryParse(decodeURIComponent(raw)); } catch (e) {} }
    if (got) nick = got;
  }
  return {
    nick: nick,
    unbDays: daysOf(pick('unb')),
    tokenHours: hoursOf(pick('_m_h5_tk')),
    havanaDays: daysOf(pick('havana_lgc2_77')),
    sgcookieDays: daysOf(pick('sgcookie')),
    tfstkDays: daysOf(pick('tfstk')),
    sessionCookies: (all || []).filter(function (c) { return !(Number(c.expires) > 0); }).length,
    total: (all || []).length,
    at: new Date().toISOString()
  };
}

/* 构造搜索接口 data 参数（纯函数） */
function buildRequest(task, catalog) {
  const CATALOG = catalog || { quickFilters: [], sorts: [{ key: 'default', sortField: '', sortValue: '' }], priceSorts: [{ key: '', sortField: '', sortValue: '' }] };
  const sf = [];
  const qf = (task.quickFilters || []).filter((k) => (CATALOG.quickFilters || []).some((x) => x.key === k));
  if (qf.length) sf.push('quickFilter:' + qf.join(','));
  if (task.minPrice != null || task.maxPrice != null) sf.push('priceRange:' + (task.minPrice ?? '') + ',' + (task.maxPrice ?? ''));
  if (task.cpvFilters && typeof task.cpvFilters === 'object' && !Array.isArray(task.cpvFilters)) {
    const cpv = [];
    Object.keys(task.cpvFilters).forEach(function (pid) {
      const vids = (Array.isArray(task.cpvFilters[pid]) ? task.cpvFilters[pid] : []).map(function (v) { return String(v); }).filter(Boolean);
      if (vids.length) cpv.push(String(pid) + ':' + vids.join(','));
    });
    if (cpv.length) sf.push(cpv.join(';'));
  }
  let sort = (CATALOG.sorts || []).find((s) => s.key === (task.sort || 'default')) || (CATALOG.sorts || [])[0] || { sortField: '', sortValue: '' };
  const ps = (CATALOG.priceSorts || []).find((s) => s.key === (task.priceSort || '')) || (CATALOG.priceSorts || [])[0] || { sortField: '', sortValue: '' };
  if (ps.sortField) sort = ps;
  else if (!sort.sortField) sort = { key: 'create', label: '最新', sortField: 'create', sortValue: 'desc' };
  const div = {};
  if (task.province) div.province = task.province;
  if (task.city) div.city = task.city;
  if (task.area) div.area = task.area;
  const extraFilter = (task.province || task.city || task.area)
    ? JSON.stringify({ divisionList: [div], excludeMultiPlacesSellers: '0', extraDivision: '' })
    : '{}';
  return {
    pageNumber: 1, keyword: task.keyword || '',
    fromFilter: !!(sf.length || sort.sortField || task.province || task.city || task.area),
    rowsPerPage: Math.min(30, Math.max(5, task.rowsPerPage || 30)),
    sortValue: sort.sortValue, sortField: sort.sortField,
    customDistance: '', gps: '',
    propValueStr: sf.length ? { searchFilter: sf.join(';') + ';' } : {},
    customGps: '', searchReqFromPage: 'pcSearch',
    extraFilterValue: extraFilter, userPositionJson: '{}'
  };
}

function detectShortfallFromMeta(meta) {
  const m = meta || {};
  if (m.rows == null || !m.requested) return null;
  const declared = (m.declared != null ? Number(m.declared) : null);
  if (m.rows >= m.requested) return null;
  if (declared != null && declared > m.rows) return { declared: declared, got: m.rows };
  return null;
}

function detectShortfallForBaseline(pageMetas, gotTotal) {
  const arr = pageMetas || [];
  for (let i = 0; i < arr.length; i++) {
    const m = arr[i] || {};
    if (m.rows == null || !m.requested) continue;
    if (m.rows === 0) continue;
    if (m.hasNextPage === false) continue;
    const declared = (m.declared != null ? Number(m.declared) : null);
    if (declared == null) continue;
    const half = Math.max(1, Math.floor(m.requested / 2));
    if (m.rows < half && declared > gotTotal) return { declared: declared, got: m.rows, page: i + 1 };
  }
  return null;
}

/* 仅替换 form-urlencoded 请求体中的 data=... 段，原样保留 bx-ua / bx-umidtoken 等风控令牌 */
function replacePostDataJson(pd, nd) {
  const segs = String(pd || '').split('&').filter(Boolean);
  let hit = false;
  const keep = segs.map(function (sg) {
    if (sg.slice(0, 5) === 'data=') { hit = true; return 'data=' + encodeURIComponent(nd); }
    return sg;
  });
  if (!hit) keep.unshift('data=' + encodeURIComponent(nd));
  return keep.join('&');
}

function createBrowser(deps) {
  const d = deps || {};
  const chromium = d.chromium;
  const DATA = d.dataDir;
  const APPKEY = d.appKey || '34839810';
  const UA = d.ua || '';
  const CATALOG = d.catalog || {};
  const getCfg = typeof d.getCfg === 'function' ? d.getCfg : () => ({});
  const getFreshInfo = typeof d.getFreshInfo === 'function' ? d.getFreshInfo : () => ({});
  const getThrottle = typeof d.getThrottle === 'function' ? d.getThrottle : () => ({});
  const getDescCache = typeof d.getDescCache === 'function' ? d.getDescCache : () => ({});
  const setNextScanAt = typeof d.setNextScanAt === 'function' ? d.setNextScanAt : () => {};
  const readJSON = d.readJSON;
  const writeJSON = d.writeJSON;
  const atomicWriteFileSync = d.atomicWriteFileSync;
  const fmtPublishAt = d.fmtPublishAt;
  const sleep = d.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = typeof d.log === 'function' ? d.log : () => {};
  const STALE_ROUNDS_TO_REBUILD = Number(d.staleRoundsToRebuild) || 3;
  const SESSION_REBUILD_MAX = Number(d.sessionRebuildMax) || 3;

  const COOKIEF = path.join(DATA, 'cookies.json');
  const LOGINPROF = path.join(DATA, 'login-profile');
  const LASTREQF = path.join(DATA, 'last-request.json');
  const FILTERTREEF = path.join(DATA, 'filter-tree-cache.json');
  const LOGIN_MARKS = ['sgcookie', 'tfstk', 'unb'];
  const SESSION_COOKIES = ['cookie2', '_tb_token_', 'havana_lgc2_77', '_hvn_lgc_'];
  const QR_TTL_MS = 90000;
  const ENSURE_PAGE_MAX_TRIES = 3;
  const FILTERTREE_CACHE_MAX = 50;

  const withPageLock = createPageLock();

  const state = {
    ctx: null,
    page: null,
    VISIBLE_OVERRIDE: false,
    visibleCoolRounds: 0,
    manualVerify: false,
    manualVerifyAt: 0,
    manualVerifySawChallenge: false,
    loggedOut: false,
    sessionExpired: false,
    loginOkAt: 0,
    loginOkUnb: null,
    loginSess: null,
    pageReloadWanted: false,
    pageMeta: {},
    lastSearchMeta: {},
    filterTreeCache: {},
    staleRounds: 0,
    sessionRebuilds: 0,
    lastSilentRefreshAt: 0
  };

  let loginIdleTimer = null;
  let loginQrChain = Promise.resolve();
  let lastLoginWarn = 0;
  let filterTreeLoaded = false;
  const descFail = {};

  /* 不落盘/不回放阿里 baxia 的风控处罚标记（x5sectag / x5secdata），避免重启后把旧处罚标记反复带回新会话 */
  const PUNISH_COOKIE_RE = /^x5sec(tag|data)$/i;
  function filterCookiesForPersist(list) {
    return (Array.isArray(list) ? list : []).filter(function (c) {
      return c && c.name && !PUNISH_COOKIE_RE.test(String(c.name));
    });
  }

  async function restoreCookies() {
    try {
      if (!fs.existsSync(COOKIEF)) return 0;
      const raw = JSON.parse(fs.readFileSync(COOKIEF, 'utf8'));
      const cs = filterCookiesForPersist(raw);
      if (!cs.length) return 0;
      await state.ctx.addCookies(cs.map(function (c) {
        return {
          name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
          expires: (typeof c.expires === 'number' ? c.expires : -1),
          httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || 'Lax'
        };
      }));
      return cs.length;
    } catch (e) { log('还原 cookie 失败: ' + String(e.message).slice(0, 90)); return 0; }
  }

  async function saveCookies() {
    if (state.loggedOut) return 0;
    try {
      const cs = filterCookiesForPersist(await state.ctx.cookies());
      const names = new Set(cs.map(function (c) { return c.name; }));
      if (!names.has('sgcookie') && !names.has('tfstk')) {
        if (!saveCookies._warned) {
          saveCookies._warned = true;
          log('⚠ 本次抓到的 cookie 里没有 sgcookie / tfstk（登录凭证），已跳过写入，保留磁盘上原有那份');
        }
        return 0;
      }
      saveCookies._warned = false;
      atomicWriteFileSync(COOKIEF, JSON.stringify(cs, null, 1));
      return cs.length;
    } catch (e) { return 0; }
  }
  saveCookies._warned = false;

  function loginSessClose() {
    const s = state.loginSess; state.loginSess = null;
    if (loginIdleTimer) { clearInterval(loginIdleTimer); loginIdleTimer = null; }
    if (!s || !s.ctx) return;
    try { s.ctx.close().catch(function () {}); } catch (e) {}
  }

  function loginIdleGuard() {
    if (loginIdleTimer) return;
    loginIdleTimer = setInterval(function () {
      if (!state.loginSess) { if (loginIdleTimer) { clearInterval(loginIdleTimer); loginIdleTimer = null; } return; }
      if (Date.now() - (state.loginSess.lastHit || 0) > 600000) {
        log('面板扫码登录：10 分钟没动静，自动关闭后台登录页。');
        loginSessClose();
      }
    }, 30000);
    try { loginIdleTimer.unref && loginIdleTimer.unref(); } catch (e) {}
  }

  async function loginSessStart() {
    if (state.loginSess && state.loginSess.ctx) return state.loginSess;
    loginSessClose();
    const args = ['--ignore-certificate-errors', '--no-sandbox', '--disable-blink-features=AutomationControlled',
      '--hide-crash-restore-bubble', '--headless=new', '--window-size=1280,900', '--disk-cache-size=268435456'];
    const c = await chromium.launchPersistentContext(LOGINPROF, {
      headless: false, userAgent: UA, locale: 'zh-CN', viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 3,
      serviceWorkers: 'block', args: args
    });
    const p = c.pages()[0] || await c.newPage();
    try { p.setDefaultTimeout(45000); } catch (e) {}
    let baseUnb = null;
    try {
      await c.clearCookies();
      const cs = await c.cookies();
      baseUnb = (cs.find(function (x) { return x.name === 'unb'; }) || {}).value || null;
    } catch (e) {}
    state.loginSess = { ctx: c, page: p, at: Date.now(), lastHit: Date.now(), png: null, err: '', baseUnb: baseUnb, finishing: false };
    loginIdleGuard();
    log('面板扫码登录：后台登录页已打开（独立 profile，不影响正在跑的扫描）');
    return state.loginSess;
  }

  async function loginSessQrOnce(forceNew) {
    const s = await loginSessStart();
    if (!forceNew && s.png && s.pngAt && Date.now() - s.pngAt < QR_TTL_MS) {
      s.lastHit = Date.now();
      return s.png;
    }
    const url = 'https://passport.goofish.com/mini_login.htm?lang=zh_cn&appName=xianyu&appEntrance=web'
      + '&styleType=vertical&bizParams=&notLoadSsoView=false&notKeepLogin=false&isMobile=false&rnd=' + Date.now();
    await s.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    let box = null;
    for (let i = 0; i < 22 && !box; i++) {
      await sleep(600);
      box = await s.page.evaluate(function () {
        const cs = [];
        document.querySelectorAll('canvas').forEach(function (e) {
          const r = e.getBoundingClientRect();
          if (r.width >= 100 && r.width <= 260 && Math.abs(r.width - r.height) < 40) {
            cs.push({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
          }
        });
        return cs[0] || null;
      }).catch(function () { return null; });
    }
    if (!box) throw new Error('登录二维码没渲染出来（passport 页可能被风控拦了），请改用浏览器窗口登录');
    const png = await s.page.screenshot({ clip: { x: box.x, y: box.y, width: box.w, height: box.h } });
    s.at = Date.now();
    s.lastHit = Date.now();
    s.png = png;
    s.pngAt = Date.now();
    return png;
  }

  function loginSessQr(forceNew) {
    const run = loginQrChain.then(function () { return loginSessQrOnce(forceNew); },
      function () { return loginSessQrOnce(forceNew); });
    loginQrChain = run.then(function () {}, function () {});
    return run;
  }

  async function loginSessFinish() {
    const s = state.loginSess; if (!s || !s.ctx) return { ok: false, err: '没有登录会话' };
    if (s.finishing) return { ok: false, err: '正在收尾' };
    let cs;
    try { cs = await s.ctx.cookies(); } catch (e) { return { ok: false, err: '读登录 cookie 失败: ' + e.message }; }
    const unb = (cs.find(function (c) { return c.name === 'unb'; }) || {}).value || null;
    if (!unb || unb === s.baseUnb) return { ok: false, err: '还没扫到' };
    s.finishing = true;
    /* 【2026-12-15 补齐主站 Cookie】只在 passport 登录页拿到 unb 就直接存盘，
       往往只有 17~20 条 cookie，缺 cna 等阿里系基础指纹，容易在 2~3 小时后触发 RGV587。
       这里顺手访问一次闲鱼首页种齐主站 cookie 再落盘（失败不影响登录成功）。 */
    try {
      if (s.page && !s.page.isClosed()) {
        await s.page.goto('https://www.goofish.com/', { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(function () {});
        await sleep(1200);
        const cs2 = await s.ctx.cookies();
        if (Array.isArray(cs2) && cs2.length >= cs.length && cs2.some(function (c) { return c.name === 'unb'; })) {
          cs = cs2;
        }
      }
    } catch (e) {}
    cs = filterCookiesForPersist(cs);
    try { atomicWriteFileSync(COOKIEF, JSON.stringify(cs, null, 1)); } catch (e) {}
    let injected = 0;
    if (state.ctx) {
      try {
        await state.ctx.addCookies(cs.map(function (c) {
          return {
            name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
            expires: (typeof c.expires === 'number' ? c.expires : -1),
            httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || 'Lax'
          };
        }));
        injected = cs.length;
        state.pageReloadWanted = true;
      } catch (e) { log('扫码成功但注入当前浏览器失败: ' + String(e.message).slice(0, 90) + '（cookie 已存盘，重启后照样生效）'); }
    }
    loginSessClose();
    state.loginOkAt = Date.now(); state.loginOkUnb = unb; state.loggedOut = false; state.sessionExpired = false;
    try { const fi = getFreshInfo(); if (fi) fi.loginImmediateAlert = false; } catch (e) {}
    /* 【2026-12-16 修复：浏览器已关闭(state.ctx===null)时扫码成功却仍显示"未登录"】
       限流切可见窗收回后 state.ctx 为 null，此时退出再扫码：cookie 已成功写盘，
       但旧逻辑 checkLogin() 直接调 state.ctx.cookies() 抛错被吞，导致 freshInfo.loginBad
       一直卡在 true，面板持续提示未登录。传入刚扫到的 cs 让 checkLogin 立即刷新状态。 */
    try { await checkLogin(state.ctx ? undefined : cs); } catch (e) {}
    if (state.ctx) { try { await saveCookies(); } catch (e) {} }
    const throttle = getThrottle();
    throttle.until = 0; throttle.level = 0; throttle.reason = ''; throttle.count = 0;
    setNextScanAt(new Date().toISOString());
    if (state.ctx) {
      log('面板扫码登录成功：unb=' + unb + '，已注入当前浏览器 ' + injected + ' 条 cookie（未重启）');
    } else {
      log('面板扫码登录成功：unb=' + unb + '，已保存 ' + cs.length + ' 条 cookie（取数浏览器待命未开，下次扫描自动加载）');
    }
    return { ok: true, logged: true, unb: unb, injected: injected || cs.length };
  }

  async function closeBrowserQuiet() {
    try { if (state.ctx) await state.ctx.close(); } catch (e) {}
    state.ctx = null; state.page = null;
  }

  function closeBrowserFireAndForget() {
    try {
      if (state.ctx) { const _c = state.ctx; state.ctx = null; state.page = null; _c.close().catch(function () {}); }
    } catch (e) {}
  }

  async function clearBrowserCookies() {
    if (state.ctx) { try { await state.ctx.clearCookies(); } catch (e) {} }
  }

  async function bringPageToFront() {
    if (state.page && !state.page.isClosed()) {
      await state.page.bringToFront().catch(() => {});
    }
  }

  async function screenshotPage(filePath) {
    if (state.page && !state.page.isClosed()) {
      await state.page.screenshot({ path: filePath, fullPage: false }).catch(() => {});
      return true;
    }
    return false;
  }

  function hardRebuildSession(reason) {
    return withPageLock('rebuildSession', function () { return __hardRebuildSessionImpl(reason); });
  }
  async function __hardRebuildSessionImpl(reason) {
    state.sessionRebuilds++;
    log('♻ 连续 ' + STALE_ROUNDS_TO_REBUILD + ' 轮只拿到旧数据（接口最新 ' + (reason || '?') + '）→ 自动重建浏览器会话（第 ' + state.sessionRebuilds + '/' + SESSION_REBUILD_MAX + ' 次）');
    log('   → 不动登录、不动筛选，只是让浏览器重新拉一次登录态和风控令牌');
    try { await saveCookies(); } catch (e) {}
    await closeBrowserQuiet();
    state.staleRounds = 0;
    await sleep(2000);
    try { await ensurePage(); log('   → 浏览器已重开，下一轮用新会话取数'); } catch (e) { log('   → 重开失败（下一轮自动重试）: ' + String(e && e.message || e).slice(0, 80)); }
  }

  async function ensurePage(tries) {
    const cfg = getCfg();
    const MAX_TRIES = Number(ENSURE_PAGE_MAX_TRIES) || 3;
    tries = Number(tries) || 0;
    if (state.ctx) {
      let dead = false;
      try { if (typeof state.ctx.isConnected === 'function' && !state.ctx.isConnected()) dead = true; } catch (e) { dead = true; }
      if (!dead) { try { state.ctx.pages(); } catch (e) { dead = true; } }
      if (dead) {
        log('取数浏览器已关闭或断开 → 自动重新打开（并还原登录 cookie）');
        await closeBrowserQuiet();
      }
    }
    if (!state.ctx) {
      const headed = cfg.headless !== true;
      const noWindow = (cfg.noWindow !== false) && !state.VISIBLE_OVERRIDE;
      const args = ['--ignore-certificate-errors', '--no-sandbox', '--disable-blink-features=AutomationControlled',
        '--hide-crash-restore-bubble', '--disk-cache-size=268435456'];
      if (headed && noWindow) args.push('--headless=new', '--window-size=1280,900');
      else if (headed) args.push('--window-size=1280,860', '--window-position=40,40');
      state.ctx = await chromium.launchPersistentContext(path.join(DATA, 'browser-profile'), {
        headless: !headed, userAgent: UA, locale: 'zh-CN', viewport: { width: 1440, height: 1000 },
        serviceWorkers: 'block', args: args
      });
      if (headed && noWindow) log('浏览器模式: 无窗口（--headless=new，真浏览器内核）—— 屏幕上不会出现窗口；被要求验证时会自动改成可见窗口');
      else if (headed) log('浏览器模式: 有头（真实 Chromium）—— 这个窗口用于取数，被要求验证时也在这个窗口里点');
      const n = await restoreCookies();
      if (n > 0) log('已还原登录 cookie ' + n + ' 条');
    }
    if (!state.page || state.page.isClosed()) {
      try { state.page = state.ctx.pages()[0] || await state.ctx.newPage(); } catch (e) {
        log('新开页面失败（' + e.message.slice(0, 60) + '）→ 重新拉起浏览器');
        await closeBrowserQuiet();
        if (tries + 1 >= MAX_TRIES) {
          throw new Error('重新拉起浏览器连续失败 ' + MAX_TRIES + ' 次，本轮放弃（下次扫描会再试）：' + String(e.message || e).slice(0, 120));
        }
        await sleep(1500);
        return ensurePage(tries + 1);
      }
      state.page.setDefaultTimeout(60000);
    }
    if (!state.manualVerify && state.pageReloadWanted) {
      state.pageReloadWanted = false;
      try {
        await state.page.goto('https://www.goofish.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        await sleep(2000);
        log('扫码登录后：取数页面已按新身份重载（baxia 令牌重新生成）');
      } catch (e) {}
    }
    if (!state.manualVerify && !/goofish\.com/.test(state.page.url() || '')) {
      await state.page.goto('https://www.goofish.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await sleep(3000);
    }
    if (!state.manualVerify) await checkLogin();
    return state.page;
  }

  async function checkLogin(cookiesOverride) {
    try {
      const freshInfo = getFreshInfo();
      let all = Array.isArray(cookiesOverride) ? cookiesOverride : null;
      if (!all) {
        if (state.ctx) all = await state.ctx.cookies();
        else all = readJSON(COOKIEF, []);
      }
      if (!Array.isArray(all)) all = [];
      const have = new Set(all.map(function (c) { return c.name; }));
      const pick = function (n) { return (all.find(function (c) { return c.name === n; }) || {}).value || null; };
      const unb = pick('unb'), sg = pick('sgcookie'), tf = pick('tfstk');
      const strong = LOGIN_MARKS.filter(function (k) { return have.has(k); });
      const sess = SESSION_COOKIES.filter(function (k) { return have.has(k); });
      freshInfo.loginUnb = unb;
      freshInfo.loginStrong = strong.length;
      freshInfo.loginMarks = strong;
      freshInfo.loginSessMarks = sess.length;
      const hasMain = !!(sg && tf && unb);
      let level = 'bad', why = '';
      if (state.sessionExpired) {
        level = 'bad';
        why = '闲鱼会话已过期，自动续签未通过，请重新扫码';
      } else if (hasMain) {
        level = 'ok';
        if (!sess.length) { level = 'warn'; why = '会话级 cookie（cookie2/_tb_token_）暂时缺失，刚开浏览器时常见，通常下一轮自动补全'; }
      } else {
        why = '缺少登录凭证：' + [sg ? null : 'sgcookie', tf ? null : 'tfstk', unb ? null : 'unb'].filter(Boolean).join(' / ');
      }
      freshInfo.loginLevel = level;
      freshInfo.loginWhy = why;
      freshInfo.loginBad = (level === 'bad');
      freshInfo.login = loginDetailOf(all);
      if (level === 'ok') {
        if (freshInfo._logged !== true) { freshInfo._logged = true; log('登录态正常：unb=' + unb + '（sgcookie+tfstk 齐全）'); }
      } else if (level === 'warn') {
        if (Date.now() - lastLoginWarn > 600000) {
          lastLoginWarn = Date.now();
          log('提示：' + why + '。这不影响抓取，通常下一轮自动恢复。');
        }
      } else if (Date.now() - lastLoginWarn > 600000) {
        lastLoginWarn = Date.now();
        log('警告：登录已失效（' + why + '）。');
        log('      平台会把你当游客，只返回约 6 小时前的旧数据 —— 面板上的商品会停在某个时间点不动。');
        log('      → 双击【0-首次扫码登录.cmd】，或在面板点【登录 / 换号】重新扫码一次（扫完会自动存好 cookie）。');
      }
    } catch (e) {}
  }

  async function pageLooksChallenged() {
    try {
      if (!state.page || state.page.isClosed()) return false;
      return await state.page.evaluate(() => {
        const t = ((document.body && document.body.innerText) || '');
        if (/请依次连出|拖动滑块|安全验证|点击完成验证|验证失败|滑块验证/.test(t)) return true;
        return !!(document.querySelector('.nc-container,.nc_iconfont,.nc_wrapper,#baxia-dialog-content,iframe[src*="punish"],iframe[src*="captcha"]'));
      });
    } catch (e) { return false; }
  }

  /* 区分「真滑块验证」和「会话过期弹登录框」：避免把 24 小时掉登录当成限流反复弹 Chrome 窗口。
     只认真正可见的登录弹窗/iframe，避免首页预埋的隐藏 DOM 误判为已掉登录。 */
  async function pageLooksLoggedOut() {
    try {
      if (!state.page || state.page.isClosed()) return false;
      return await state.page.evaluate(() => {
        const t = ((document.body && document.body.innerText) || '');
        if (/短信登录|密码登录|手机扫码安全登录|闲鱼APP扫码/.test(t)) return true;
        const nodes = document.querySelectorAll('[class*="login-modal"],[class*="loginDialog"],iframe[src*="passport.goofish.com"],iframe[src*="login.taobao.com"]');
        for (const el of nodes) {
          const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
          if (st && (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0)) continue;
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (r && r.width > 10 && r.height > 10) return true;
        }
        return false;
      });
    } catch (e) { return false; }
  }

  function filterTreeLoad() {
    if (filterTreeLoaded) return;
    filterTreeLoaded = true;
    try {
      const o = readJSON(FILTERTREEF, null);
      if (o && typeof o === 'object') state.filterTreeCache = o;
    } catch (e) {}
  }
  function filterTreeSave() {
    try { writeJSON(FILTERTREEF, state.filterTreeCache); } catch (e) {}
  }
  function filterTreeStore(key, groups) {
    try {
      state.filterTreeCache[key] = groups;
      const keys = Object.keys(state.filterTreeCache);
      if (keys.length > FILTERTREE_CACHE_MAX) {
        const drop = keys.slice(0, keys.length - FILTERTREE_CACHE_MAX);
        drop.forEach(function (k) { delete state.filterTreeCache[k]; });
      }
      filterTreeSave();
    } catch (e) {}
  }

  function detectShortfall() {
    return detectShortfallFromMeta(state.lastSearchMeta);
  }

  async function callSearch(task, pageNo) {
    const cfg = getCfg();
    pageNo = pageNo || 1;
    const p = await ensurePage();
    /* 使用闲鱼官网原生搜索 URL（不再拼接假参数 &__pg=，避免在 Referer 与 baxia 上报中暴露异常参数） */
    const searchUrl = 'https://www.goofish.com/search?q=' + encodeURIComponent(task.keyword || '');
    const wanted = JSON.stringify(buildRequest(task, CATALOG));

    const raw = await new Promise(function (resolve, reject) {
      let settled = false;
      const cleanup = function () {
        try { p.off('response', onResp); } catch (e) {}
        try { p.unroute('**/*idlemtopsearch*', onRoute); } catch (e) {}
        try { if (typeof __cst !== 'undefined' && __cst) clearTimeout(__cst); } catch (e) {}
      };
      const finish = function (fn, arg) { if (settled) return; settled = true; cleanup(); fn(arg); };

      const onRoute = async function (route) {
        const r = route.request();
        try {
          const u = new URL(r.url());
          const pd = r.postData() || '';
          const m = /data=([^&]*)/.exec(pd);
          if (m && u.pathname.indexOf('idlemtopsearch.pc.search/1.0') >= 0) {
            const obj = JSON.parse(decodeURIComponent(m[1]));
            obj.pageNumber = pageNo;
            const mine = JSON.parse(wanted);
            ['fromFilter', 'sortField', 'sortValue', 'propValueStr', 'extraFilterValue', 'rowsPerPage'].forEach(function (k) {
              if (mine[k] !== undefined) obj[k] = mine[k];
            });
            const nd = JSON.stringify(obj);
            const t = u.searchParams.get('t');
            const cs = await state.ctx.cookies();
            const token = goofishTokenOf(cs);
            if (token && t) u.searchParams.set('sign', md5(token + '&' + t + '&' + APPKEY + '&' + nd));
            const newPd = replacePostDataJson(pd, nd);
            const bxNames = newPd.split('&').filter(function (sg) { return /^bx[-_]/.test(sg); }).map(function (sg) { return sg.split('=')[0]; });
            if (!bxNames.length) log('警告：原始请求不含 bx-* 风控令牌，返回结果可能被风控降级');
            return route.continue({ url: u.toString(), postData: newPd });
          }
        } catch (e) {}
        return route.continue();
      };

      const onResp = async function (r) {
        if (r.url().indexOf('idlemtopsearch.pc.search/1.0') < 0) return;
        let body = ''; try { body = await r.text(); } catch (e) { return; }
        finish(resolve, body);
      };

      p.route('**/*idlemtopsearch*', onRoute).then(function () {
        p.on('response', onResp);
        const nav = (p.url && p.url() === searchUrl)
          ? p.reload({ waitUntil: 'domcontentloaded', timeout: 20000 })
          : p.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        nav.catch(function (e) {
          finish(reject, new Error('打开搜索页失败: ' + e.message));
        });
      }).catch(function (e) { finish(reject, new Error('注册拦截失败: ' + e.message)); });

      const __cst = setTimeout(function () { finish(reject, new Error('搜索超时（35秒，接口未回包）')); }, 35000);
      if (__cst.unref) __cst.unref();
    });

    let j; try { j = JSON.parse(raw); } catch (e) { throw new Error('响应非JSON: ' + String(raw).slice(0, 80)); }
    const ret = (j.ret || []).join('|');
    if (!/SUCCESS/.test(ret)) throw new Error('接口返回: ' + ret.slice(0, 120));
    if (state.sessionExpired) state.sessionExpired = false;
    /* 轻度自然浏览动作：避免长时间挂机全程零页面滚动轨迹 */
    try {
      p.evaluate(function () {
        try { window.scrollBy(0, 120 + Math.floor(Math.random() * 240)); } catch (e) {}
      }).catch(function () {});
    } catch (e) {}
    const off = (cfg.publishTimeOffsetHours || 0) * 3600000;
    const items = [];
    for (const it of ((j.data && j.data.resultList) || [])) {
      const m = (it.data && it.data.item && it.data.item.main) || {}, ex = m.exContent || {}, a = (m.clickParam && m.clickParam.args) || {};
      const id = String(ex.itemId || a.item_id || '');
      if (!id) continue;
      const pt = Number(a.publishTime || 0);
      let credit = '', relTime = '';
      try {
        const ft = ex.fishTags;
        if (ft && typeof ft === 'object') {
          Object.keys(ft).forEach(function (g) {
            const tl = ft[g] && ft[g].tagList;
            if (!Array.isArray(tl)) return;
            tl.forEach(function (x) {
              const c = x && x.data && x.data.content;
              if (!c) return;
              const mm = /卖家信用(极好|优秀|良好|一般)/.exec(c);
              if (mm) credit = mm[1];
              if (/(分钟|小时|天)前发布|刚刚发布/.test(c)) relTime = c;
            });
          });
        }
      } catch (e) {}
      let tags = [];
      try {
        const su = JSON.parse(a.serviceUtParams || '[]');
        su.forEach(function (x) {
          const c = x && x.args && x.args.content;
          if (c && String(c).length < 30) tags.push(String(c));
        });
      } catch (e) {}
      let sid = '';
      try {
        const jh = (ex.jump2XianYuHao && ex.jump2XianYuHao.clickParam && ex.jump2XianYuHao.clickParam.args) || {};
        sid = String(jh.seller_id || a.seller_id || '');
      } catch (e) {}
      let sellerRate = '', sellerDeals = 0;
      try {
        const tl = (ex.userFishShopLabel && ex.userFishShopLabel.tagList) || [];
        for (const x of tl) {
          const c = x && x.data && x.data.content;
          if (!c) continue;
          const m1 = /(\d+(?:\.\d+)?)\s*条评价/.exec(c); if (m1) sellerDeals = Number(m1[1]);
          const m2 = /好评率\s*(\d+(?:\.\d+)?)%/.exec(c); if (m2) sellerRate = m2[1] + '%';
        }
      } catch (e) {}
      if (!sellerDeals) sellerRate = '';
      const _p = a.price, _sent = (_p != null && Number(_p) >= 1000000);
      items.push({
        itemId: id, task: task.name, keyword: task.keyword, credit: credit, relTime: relTime, tags: tags,
        title: String(ex.title || '').replace(/\s+/g, ' ').trim(),
        price: Number(_p), priceText: _sent ? '价格面议' : ('¥' + (_p == null ? '' : _p)),
        area: ex.area || '', seller: ex.userNickName || '',
        sellerId: sid, sellerRate: sellerRate, sellerDeals: sellerDeals,
        publishTime: pt, publishTimeAdjusted: pt ? pt + off : 0,
        publishAt: pt ? fmtPublishAt(pt + off) : '',
        ageMinutes: pt ? Math.round((Date.now() - (pt + off)) / 60000) : null,
        pic: (ex.picUrl || '').replace(/^http:/, 'https:'),
        url: 'https://www.goofish.com/item?id=' + id,
        foundAt: new Date().toISOString()
      });
    }
    try {
      const wantObj = JSON.parse(wanted);
      const ri = (j.data && j.data.resultInfo) || {};
      const rf = ri.searchResControlFields || {};
      const declared = (rf.numFound != null ? Number(rf.numFound) : (ri.numFound != null ? Number(ri.numFound) : (ri.totalCount != null ? Number(ri.totalCount) : null)));
      const meta = {
        at: new Date().toISOString(), task: task.name, pageNo: pageNo, keyword: task.keyword,
        params: wantObj, requested: Number(wantObj.rowsPerPage || 0), rows: items.length,
        declared: (isFinite(declared) ? declared : null),
        hasNextPage: (ri.hasNextPage == null ? null : !!ri.hasNextPage),
        resultInfoKeys: Object.keys(ri).slice(0, 18),
        rawListLen: ((j.data && j.data.resultList) || []).length
      };
      state.pageMeta = meta;
      if (pageNo === 1) {
        state.lastSearchMeta = meta;
        try {
          const cpv = (ri.sqiControlFields && ri.sqiControlFields.cpvNavigatorDo && ri.sqiControlFields.cpvNavigatorDo.tabList) || [];
          if (cpv.length) {
            filterTreeStore(String(task.keyword || '').toLowerCase(), cpv.map(function (g) {
              return {
                pid: String(g.pid || ''), pname: g.pname || '', values: (g.pvTermList || []).map(function (x) {
                  return { vid: String(x.vid != null ? x.vid : ''), label: x.vname || String(x.vid || '') };
                })
              };
            }));
          }
        } catch (e) {}
        let hist = readJSON(LASTREQF, []); if (!Array.isArray(hist)) hist = [];
        hist.push(meta); writeJSON(LASTREQF, hist.slice(-40));
        const sf = detectShortfall();
        if (sf) log('注意：第1页只要到 ' + sf.got + ' 条，服务端却自报有 ' + sf.declared + ' 条 —— 疑似被限流少返（不是没货）');
      }
    } catch (e) {}
    return items;
  }

  /* 直接打开商品详情页并监听原生 idle.pc.detail 响应，不再多余拦截改写 postData 与重算 sign */
  async function fetchDesc(itemId) {
    let p;
    try { p = await ensurePage(); } catch (e) { return null; }
    let captured = null;
    const onResp = async (r) => {
      if (captured) return;
      if (r.url().indexOf('idle.pc.detail') < 0) return;
      try {
        const t = await r.text();
        if (t.indexOf('"desc"') < 0) return;
        const j = JSON.parse(t);
        const it = (j.data && j.data.itemDO) || {};
        captured = { title: it.title || '', desc: String(it.desc || '').slice(0, 2000) };
      } catch (e) {}
    };
    try {
      p.on('response', onResp);
      try { await p.goto('https://www.goofish.com/item?id=' + itemId, { waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (e) {}
      for (let i = 0; i < 30 && !captured; i++) await sleep(150);
    } finally {
      try { p.off('response', onResp); } catch (e) {}
    }
    return captured;
  }

  async function getDesc(itemId) {
    const descCache = getDescCache();
    if (Object.prototype.hasOwnProperty.call(descCache, itemId)) return descCache[itemId];
    let d = null;
    try {
      const r = await fetchDesc(itemId);
      if (r && typeof r.desc === 'string' && r.desc.length) d = r.desc;
    } catch (e) {}
    if (d == null) {
      descFail[itemId] = (descFail[itemId] || 0) + 1;
      if (descFail[itemId] < 3) return null;
      d = '';
    }
    delete descFail[itemId];
    if (d === '') { return null; }
    descCache[itemId] = d;
    const keys = Object.keys(descCache);
    if (keys.length > 4000) { keys.slice(0, keys.length - 3000).forEach(function (k) { delete descCache[k]; }); }
    return d;
  }

  function hasStaleBrowsers() {
    try {
      const out = execSync('tasklist /FI "IMAGENAME eq chrome.exe" /NH /FO CSV', { windowsHide: true, encoding: 'utf8', timeout: 4000 });
      return /chrome\.exe/i.test(out);
    } catch (e) { return false; }
  }

  function killByProfileAsync() {
    try {
      const escPs = function (s) { return String(s || '').replace(/'/g, "''"); };
      const p1 = escPs(path.join(DATA, 'browser-profile'));
      const p2 = escPs(path.join(DATA, 'login-profile'));
      const ps = "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'chrome*' -and $_.CommandLine -and ($_.CommandLine.IndexOf('" + p1 + "',[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $_.CommandLine.IndexOf('" + p2 + "',[StringComparison]::OrdinalIgnoreCase) -ge 0) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
      const b64 = Buffer.from(ps, 'utf16le').toString('base64');
      spawnAsync('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', b64],
        { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch (e) {}
  }

  /* Session 过期时尝试回闲鱼首页走一次静默续签（利用尚在有效期的 sgcookie/tfstk），
     30 分钟内最多尝试 1 次，绝不循环发请求；若首页本身已要求扫码则返回 loggedOut=true。 */
  async function trySilentSessionRefresh() {
    const COOLDOWN_MS = 30 * 60 * 1000;
    if (state.loggedOut || state.manualVerify) return { attempted: false, ok: false };
    if (Date.now() - Number(state.lastSilentRefreshAt || 0) < COOLDOWN_MS) {
      return { attempted: false, ok: false, cooled: true };
    }
    state.lastSilentRefreshAt = Date.now();
    try {
      const p = await ensurePage();
      if (!p || p.isClosed()) return { attempted: true, ok: false };
      const before = await state.ctx.cookies().catch(() => []);
      const pick = (arr, name) => ((arr || []).find((c) => c && c.name === name && String(c.domain || '').indexOf('goofish') >= 0) || {}).value || '';
      const oldC2 = pick(before, 'cookie2');
      const oldTk = pick(before, '_m_h5_tk');
      await p.goto('https://www.goofish.com/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
      await sleep(4000);
      if (await pageLooksLoggedOut()) {
        state.sessionExpired = true;
        return { attempted: true, ok: false, loggedOut: true };
      }
      state.sessionExpired = false;
      const after = await state.ctx.cookies().catch(() => []);
      const changed = (pick(after, 'cookie2') !== oldC2) || (pick(after, '_m_h5_tk') !== oldTk);
      await saveCookies();
      await checkLogin();
      return { attempted: true, ok: true, changed: changed };
    } catch (e) {
      return { attempted: true, ok: false, error: String((e && e.message) || e).slice(0, 80) };
    }
  }

  return {
    state,
    COOKIEF,
    LOGINPROF,
    LASTREQF,
    FILTERTREEF,
    withPageLock,
    restoreCookies,
    saveCookies,
    loginSessClose,
    loginSessStart,
    loginSessQr,
    loginSessFinish,
    closeBrowserQuiet,
    closeBrowserFireAndForget,
    clearBrowserCookies,
    bringPageToFront,
    screenshotPage,
    hardRebuildSession,
    ensurePage,
    checkLogin,
    pageLooksChallenged,
    pageLooksLoggedOut,
    trySilentSessionRefresh,
    buildRequest: (task) => buildRequest(task, CATALOG),
    filterTreeLoad,
    filterTreeSave,
    filterTreeStore,
    detectShortfall,
    detectShortfallForBaseline,
    callSearch,
    fetchDesc,
    getDesc,
    hasStaleBrowsers,
    killByProfileAsync
  };
}

module.exports = {
  createBrowser,
  createPageLock,
  goofishTokenOf,
  goofishTokenRaw,
  loginDetailOf,
  buildRequest,
  replacePostDataJson,
  detectShortfallFromMeta,
  detectShortfallForBaseline
};
