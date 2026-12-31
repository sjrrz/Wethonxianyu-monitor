'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  createBrowser,
  createPageLock,
  goofishTokenOf,
  goofishTokenRaw,
  loginDetailOf,
  buildRequest,
  replacePostDataJson,
  detectShortfallFromMeta,
  detectShortfallForBaseline
} = require('../src/browser.cjs');

describe('src/browser.cjs · Cookie 域名优选与寿命解析', () => {
  it('goofishTokenOf 优先选择 goofish 域而非 taobao 域', () => {
    const cs = [
      { name: '_m_h5_tk', domain: '.taobao.com', value: 'taobao_tok_12345' },
      { name: '_m_h5_tk', domain: '.goofish.com', value: 'goofish_tok_67890' }
    ];
    assert.equal(goofishTokenOf(cs), 'goofish');
    assert.equal(goofishTokenRaw(cs), 'goofish_tok_67890');
  });

  it('loginDetailOf 准确计算 _m_h5_tk 剩余小时数与 sdkSilent 昵称', () => {
    const now = Date.now();
    const exp2h = (now + 2 * 3600 * 1000) / 1000;
    const exp3d = (now + 3 * 86400 * 1000) / 1000;
    const sdk = Buffer.from(JSON.stringify({ loginId: 't**9' }), 'utf8').toString('base64');
    const d = loginDetailOf([
      { name: '_m_h5_tk', value: 'abc_123', expires: exp2h },
      { name: 'unb', value: '12345', expires: exp3d },
      { name: 'last_u_xianyu_xianyu_sdkSilent', value: sdk, expires: -1 }
    ]);
    assert.equal(d.nick, 't**9');
    assert.ok(Math.abs(d.tokenHours - 2) <= 0.2);
    assert.ok(Math.abs(d.unbDays - 3) <= 0.2);
    assert.equal(d.sessionCookies, 1);
  });
});

describe('src/browser.cjs · 搜索请求构造与少返判定', () => {
  const CATALOG = {
    quickFilters: [{ key: 'filterPersonal', label: '个人闲置' }],
    sorts: [{ key: 'default', sortField: '', sortValue: '' }],
    priceSorts: [
      { key: '', sortField: '', sortValue: '' },
      { key: 'priceAsc', sortField: 'price', sortValue: 'asc' }
    ]
  };

  it('buildRequest 正确拼装价格、快捷筛选、官方 cpvFilters 与地区', () => {
    const req = buildRequest({
      keyword: '苹果',
      minPrice: 500,
      maxPrice: 3999,
      province: '广西',
      city: '桂林',
      quickFilters: ['filterPersonal', 'invalidKey'],
      cpvFilters: { '100': ['200', '201'] },
      rowsPerPage: 30
    }, CATALOG);
    assert.equal(req.sortField, 'create');
    assert.equal(req.sortValue, 'desc');
    assert.equal(req.propValueStr.searchFilter, 'quickFilter:filterPersonal;priceRange:500,3999;100:200,201;');
    assert.deepEqual(JSON.parse(req.extraFilterValue), {
      divisionList: [{ province: '广西', city: '桂林' }],
      excludeMultiPlacesSellers: '0',
      extraDivision: ''
    });
  });

  it('detectShortfallFromMeta 与 detectShortfallForBaseline 准确识别少返与正常翻底', () => {
    assert.deepEqual(detectShortfallFromMeta({ rows: 5, requested: 30, declared: 100 }), { declared: 100, got: 5 });
    assert.equal(detectShortfallFromMeta({ rows: 30, requested: 30, declared: 100 }), null);

    // 第 2 页回 29 条属于分页边界正常抖动，不判少返
    assert.equal(detectShortfallForBaseline([
      { rows: 30, requested: 30, declared: 500 },
      { rows: 29, requested: 30, declared: 500 }
    ], 59), null);
    // 第 2 页回 5 条且声明 500 条 → 判少返
    assert.deepEqual(detectShortfallForBaseline([
      { rows: 30, requested: 30, declared: 500 },
      { rows: 5, requested: 30, declared: 500 }
    ], 35), { declared: 500, got: 5, page: 2 });
  });

  it('createPageLock 保证并发串行且单次抛错不锁死后续队列', async () => {
    const withPageLock = createPageLock();
    const order = [];
    const p1 = withPageLock('scanOnce', async () => {
      order.push('s1');
      await new Promise((r) => setTimeout(r, 30));
      order.push('e1');
      return 'ok1';
    });
    const p2 = withPageLock('filtertree', async () => {
      order.push('s2');
      throw new Error('err2');
    }).catch((e) => e.message);
    const p3 = withPageLock('diag', async () => {
      order.push('s3');
      return 'ok3';
    });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1, 'ok1');
    assert.equal(r2, 'err2');
    assert.equal(r3, 'ok3');
    assert.deepEqual(order, ['s1', 'e1', 's2', 's3']);
  });

  it('replacePostDataJson 仅替换 data 段并原样保留 bx-ua / bx-umidtoken 风控令牌', () => {
    const orig = 'bx-ua=abc123&data=%7B%22itemId%22%3A%221%22%7D&bx-umidtoken=tok_xyz';
    const next = replacePostDataJson(orig, '{"itemId":"999"}');
    assert.ok(next.includes('bx-ua=abc123'), '应保留 bx-ua');
    assert.ok(next.includes('bx-umidtoken=tok_xyz'), '应保留 bx-umidtoken');
    assert.ok(next.includes('data=' + encodeURIComponent('{"itemId":"999"}')), '应替换为新 data');

    const noData = 'bx-ua=only';
    const added = replacePostDataJson(noData, '{"x":1}');
    assert.equal(added, 'data=' + encodeURIComponent('{"x":1}') + '&bx-ua=only');
  });

  it('loginSessFinish 拿到 unb 后会预热主站补齐 cna 等完整 Cookie 再存盘', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-browser-qr-'));
    try {
      const bm = createBrowser({
        dataDir: tmpDir,
        sleep: async () => {},
        log: () => {},
        readJSON: (_f, d) => d,
        writeJSON: () => {},
        atomicWriteFileSync: (f, c) => fs.writeFileSync(f, c, 'utf8'),
        fmtPublishAt: () => ''
      });
      let visitedHome = false;
      let injectedCookies = [];
      bm.state.ctx = {
        addCookies: async (arr) => { injectedCookies = arr; },
        cookies: async () => injectedCookies
      };
      bm.state.loginSess = {
        baseUnb: null,
        finishing: false,
        page: {
          isClosed: () => false,
          goto: async (url) => { if (url === 'https://www.goofish.com/') visitedHome = true; }
        },
        ctx: {
          cookies: async () => visitedHome
            ? [
                { name: 'unb', value: '998877', domain: '.goofish.com', path: '/' },
                { name: 'sgcookie', value: 'sg1', domain: '.goofish.com', path: '/' },
                { name: 'tfstk', value: 'tf1', domain: '.goofish.com', path: '/' },
                { name: 'cna', value: 'cna_fp_1', domain: '.goofish.com', path: '/' }
              ]
            : [
                { name: 'unb', value: '998877', domain: '.goofish.com', path: '/' },
                { name: 'sgcookie', value: 'sg1', domain: '.goofish.com', path: '/' }
              ],
          close: async () => {}
        }
      };
      const r = await bm.loginSessFinish();
      assert.equal(r.ok, true);
      assert.equal(visitedHome, true, '应先访问闲鱼首页补齐主站 Cookie');
      assert.equal(r.injected, 4, '应注入补齐后的完整 4 条 Cookie');
      const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'cookies.json'), 'utf8'));
      assert.ok(saved.some((c) => c.name === 'cna'), '落盘 cookies.json 应包含 cna');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('loginSessFinish 在取数浏览器尚未启动(state.ctx=null)时也能立刻刷新 freshInfo 为已登录', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-browser-qr-nullctx-'));
    try {
      const freshInfo = { loginBad: true, loginUnb: null, loginLevel: 'bad', loginWhy: '已手动退出账号' };
      const bm = createBrowser({
        dataDir: tmpDir,
        getFreshInfo: () => freshInfo,
        sleep: async () => {},
        log: () => {},
        readJSON: (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d),
        writeJSON: () => {},
        atomicWriteFileSync: (f, c) => fs.writeFileSync(f, c, 'utf8'),
        fmtPublishAt: () => ''
      });
      bm.state.ctx = null;
      bm.state.loggedOut = true;
      bm.state.loginSess = {
        baseUnb: null,
        finishing: false,
        page: { isClosed: () => false, goto: async () => {} },
        ctx: {
          cookies: async () => [
            { name: 'unb', value: '2200651806796', domain: '.goofish.com', path: '/' },
            { name: 'sgcookie', value: 'sg_ok', domain: '.goofish.com', path: '/' },
            { name: 'tfstk', value: 'tf_ok', domain: '.goofish.com', path: '/' },
            { name: 'cookie2', value: 'ck2', domain: '.goofish.com', path: '/' }
          ],
          close: async () => {}
        }
      };
      const r = await bm.loginSessFinish();
      assert.equal(r.ok, true);
      assert.equal(r.logged, true);
      assert.equal(bm.state.loggedOut, false);
      assert.equal(freshInfo.loginBad, false, '扫码成功后 loginBad 必须立刻变为 false');
      assert.equal(freshInfo.loginUnb, '2200651806796');
      assert.equal(freshInfo.loginLevel, 'ok');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('saveCookies 与 restoreCookies 自动过滤阿里风控处罚标记 x5sectag / x5secdata', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-browser-x5sec-'));
    try {
      const bm = createBrowser({
        dataDir: tmpDir,
        sleep: async () => {},
        log: () => {},
        readJSON: (_f, d) => d,
        writeJSON: () => {},
        atomicWriteFileSync: (f, c) => fs.writeFileSync(f, c, 'utf8'),
        fmtPublishAt: () => ''
      });
      let restored = [];
      bm.state.ctx = {
        cookies: async () => [
          { name: 'unb', value: '123', domain: '.goofish.com', path: '/' },
          { name: 'sgcookie', value: 'sg', domain: '.goofish.com', path: '/' },
          { name: 'tfstk', value: 'tf', domain: '.goofish.com', path: '/' },
          { name: 'x5sectag', value: 'punish', domain: 'h5api.m.goofish.com', path: '/' },
          { name: 'x5secdata', value: 'punish2', domain: 'h5api.m.goofish.com', path: '/' }
        ],
        addCookies: async (arr) => { restored = arr; }
      };
      const savedN = await bm.saveCookies();
      assert.equal(savedN, 3);
      const onDisk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'cookies.json'), 'utf8'));
      assert.equal(onDisk.some((c) => /x5sec(tag|data)/i.test(c.name)), false);

      // 即使磁盘上残留了旧的 x5sectag，restoreCookies 也不会回放进浏览器
      onDisk.push({ name: 'x5sectag', value: 'stale', domain: 'h5api.m.goofish.com', path: '/' });
      fs.writeFileSync(path.join(tmpDir, 'cookies.json'), JSON.stringify(onDisk), 'utf8');
      const restN = await bm.restoreCookies();
      assert.equal(restN, 3);
      assert.equal(restored.some((c) => /x5sec(tag|data)/i.test(c.name)), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sessionExpired 期间 checkLogin 不会把 loginBad 洗白为 ok，且扫码后会过滤 x5sectag 并恢复', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-browser-sessexp-'));
    try {
      const freshInfo = {};
      const bm = createBrowser({
        dataDir: tmpDir,
        getFreshInfo: () => freshInfo,
        sleep: async () => {},
        log: () => {},
        readJSON: (_f, d) => d,
        writeJSON: () => {},
        atomicWriteFileSync: (f, c) => fs.writeFileSync(f, c, 'utf8'),
        fmtPublishAt: () => ''
      });
      bm.state.sessionExpired = true;
      bm.state.ctx = {
        cookies: async () => [
          { name: 'unb', value: '123', domain: '.goofish.com', path: '/' },
          { name: 'sgcookie', value: 'sg', domain: '.goofish.com', path: '/' },
          { name: 'tfstk', value: 'tf', domain: '.goofish.com', path: '/' }
        ],
        addCookies: async () => {}
      };
      await bm.checkLogin();
      assert.equal(freshInfo.loginBad, true, 'sessionExpired=true 时 checkLogin 不可把登录态洗白成 ok');
      assert.equal(freshInfo.loginLevel, 'bad');

      bm.state.loginSess = {
        baseUnb: null,
        finishing: false,
        page: { isClosed: () => false, goto: async () => {} },
        ctx: {
          cookies: async () => [
            { name: 'unb', value: '123', domain: '.goofish.com', path: '/' },
            { name: 'sgcookie', value: 'sg', domain: '.goofish.com', path: '/' },
            { name: 'tfstk', value: 'tf', domain: '.goofish.com', path: '/' },
            { name: 'cookie2', value: 'ck2', domain: '.goofish.com', path: '/' },
            { name: 'x5sectag', value: 'punish', domain: 'h5api.m.goofish.com', path: '/' }
          ],
          close: async () => {}
        }
      };
      const r = await bm.loginSessFinish();
      assert.equal(r.ok, true);
      assert.equal(bm.state.sessionExpired, false);
      const onDisk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'cookies.json'), 'utf8'));
      assert.equal(onDisk.some((c) => /x5sec(tag|data)/i.test(c.name)), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
