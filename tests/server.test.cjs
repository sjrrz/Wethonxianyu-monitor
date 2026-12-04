'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { Readable } = require('node:stream');

const {
  createServer,
  readBody,
  localReqAllowed,
  requirePost
} = require('../src/server.cjs');

function httpReq({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

describe('src/server.cjs · 安全护栏与 readBody', () => {
  it('localReqAllowed 放行本机面板与托盘，拦截跨站与 DNS Rebinding', () => {
    assert.equal(localReqAllowed({ url: '/__scan/config', method: 'POST', headers: { host: '127.0.0.1:59288', origin: 'http://127.0.0.1:59288', 'sec-fetch-site': 'same-origin' } }, 59288), '');
    assert.equal(localReqAllowed({ url: '/__scan/stop', method: 'POST', headers: { host: '127.0.0.1:59288' } }, 59288), '');
    assert.equal(localReqAllowed({ url: '/', method: 'GET', headers: { host: 'localhost:59288', 'sec-fetch-site': 'cross-site' } }, 59288), '');
    assert.notEqual(localReqAllowed({ url: '/__scan/hits.json', method: 'GET', headers: { host: 'evil.com:59288' } }, 59288), '');
    assert.notEqual(localReqAllowed({ url: '/__scan/config', method: 'POST', headers: { host: '127.0.0.1:59288', origin: 'https://evil.com' } }, 59288), '');
    assert.notEqual(localReqAllowed({ url: '/__scan/config', method: 'POST', headers: { host: '127.0.0.1:59288', origin: 'null' } }, 59288), '');
    assert.notEqual(localReqAllowed({ url: '/__scan/relogin', method: 'GET', headers: { host: '127.0.0.1:59288', 'sec-fetch-site': 'cross-site' } }, 59288), '');
  });

  it('readBody 正常读取并在超出 maxBytes 时拒绝', async () => {
    const okStream = Readable.from([Buffer.from('{"a":1}')]);
    assert.equal(await readBody(okStream, 1024), '{"a":1}');

    const bigStream = Readable.from([Buffer.alloc(200, 'x')]);
    await assert.rejects(() => readBody(bigStream, 50), /请求体过大/);
  });

  it('requirePost 拦截非 POST 并返回 405 + allow: POST', () => {
    let code = 0, hdrs = null, body = '';
    const fakeRes = {
      writeHead(c, h) { code = c; hdrs = h; },
      end(b) { body = b; }
    };
    assert.equal(requirePost({ method: 'GET' }, fakeRes), false);
    assert.equal(code, 405);
    assert.equal(hdrs.allow, 'POST');
    assert.match(body, /method not allowed/);
    assert.equal(requirePost({ method: 'POST' }, fakeRes), true);
  });
});

describe('src/server.cjs · 真实本地 HTTP 路由集成测试', () => {
  it('真实起端口验证安全拦截、POST 强制、ETag 304 与标已读回写', async () => {
    const ROOT = path.resolve(__dirname, '..');
    let hits = [
      { itemId: 'it1', title: '测试手机', price: 1500, read: false, foundAt: '2026-12-01T10:00:00.000Z' }
    ];
    let writeScheduled = 0;
    const srvMod = createServer({
      ROOT,
      DATA: path.join(ROOT, 'data'),
      CFGF: path.join(ROOT, 'config.example.json'),
      HITSF: path.join(ROOT, 'data', 'hits.json'),
      COOKIEF: path.join(ROOT, 'data', 'cookies.json'),
      INJECT: path.join(ROOT, 'panel', 'inject.js'),
      FAVICON: path.join(ROOT, 'assets', 'favicon.ico'),
      ICONPNG: path.join(ROOT, 'assets', 'icon-web.png'),
      PW: '',
      ABOUT: { version: '1.0.0', author: 'Wethon', builtAt: '' },
      CATALOG: { quickFilters: [], sorts: [], priceSorts: [], provinces: ['广西'] },
      bootAt: Date.now(),
      cfg: { port: 0, autoOpen: false, intervalSeconds: 300, tasks: [] },
      freshInfo: { perTask: [] },
      bstate: { filterTreeCache: {}, lastSearchMeta: {}, staleRounds: 0, sessionRebuilds: 0 },
      throttle: { level: 0, until: 0, reason: '', count: 0 },
      seen: {},
      descCache: {},
      sellerBlocklist: {},
      sellerProfiles: {},
      deepState: {},
      __seedPending: {},
      chromium: null,
      notifyLayer: { getStats: () => ({ sent: 0, failed: 0, tracked: 0 }), normalizeConfig: (x) => x, buildEnabled: () => [] },
      priceMemory: { count: () => 0, isBroken: () => false },
      rt: {
        get hits() { return hits; },
        set hits(v) { hits = v; },
        get nextScanAt() { return null; },
        set nextScanAt(_v) {},
        get resumeNotBefore() { return 0; },
        set resumeNotBefore(_v) {},
        get holdOn() { return true; },
        get holdSince() { return Date.now(); },
        get holdResumedAt() { return 0; },
        get roundNo() { return 0; },
        get lastRoundAt() { return 0; },
        get lastRoundDoneAt() { return 0; },
        get lastRoundErr() { return ''; },
        get lastRoundFresh() { return 0; },
        get lastRoundSeeded() { return 0; },
        get lastUpdate() { return new Date().toISOString(); },
        get tokenFail() { return 0; },
        get tokenWarn() { return false; },
        get signFailRounds() { return 0; },
        get netErrRounds() { return 0; },
        get stop() { return false; },
        get remoteStatus() { return null; }
      },
      log: () => {},
      writeJSON: () => {},
      hitFoundMs: (h) => Date.parse(h.foundAt || '') || 0,
      nap: async () => {},
      withPageLock: (_l, fn) => fn(),
      callSearch: async () => [],
      checkLogin: async () => {},
      clearBrowserCookies: async () => {},
      ensurePage: async () => null,
      filterTreeLoad: () => {},
      getWordHits: () => ({}),
      holdSet: () => {},
      localFilter: () => true,
      dropStatsLine: () => '',
      resetDropStats: () => {},
      snapshotWordHits: () => '{}',
      restoreWordHits: () => {},
      setSellerBlockSilent: () => {},
      loginSessClose: () => {},
      loginSessFinish: async () => ({ ok: false }),
      loginSessQr: async () => Buffer.alloc(0),
      mergeNotifyConfig: (n) => n,
      notifyConfigForPanel: () => ({}),
      notify: async () => ({ sent: 0, failed: 0, skipped: 0 }),
      notifyRetryLoad: () => [],
      rebaselineNow: async () => ({}),
      scheduleHitsWrite: () => { writeScheduled++; },
      shutdown: () => {},
      sigOfTask: () => '',
      sellerBlockAdd: () => 0,
      sellerBlockClearHidden: () => ({ items: 0, sellers: 0 }),
      sellerBlockDel: () => 0,
      sellerBlockSave: () => {},
      sellerBlocked: () => null,
      sellerPreviewOf: () => ({ ok: true }),
      updateSellerSuspects: () => {}
    });

    const ok = await srvMod.startProxy();
    assert.equal(ok, true);
    const port = srvMod.getServer().address().port;
    try {
      // 1) 跨站 Origin 与非法 Host 必回 403
      const rEvilHost = await httpReq({ port, reqPath: '/__scan/catalog', headers: { host: 'evil.com:' + port } });
      assert.equal(rEvilHost.status, 403);
      const rEvilOrigin = await httpReq({ port, reqPath: '/__scan/catalog', headers: { origin: 'https://evil.com' } });
      assert.equal(rEvilOrigin.status, 403);
      const rCrossSite = await httpReq({ port, reqPath: '/__scan/relogin', headers: { 'sec-fetch-site': 'cross-site' } });
      assert.equal(rCrossSite.status, 403);

      // 2) GET 调写接口必回 405
      const rGetHold = await httpReq({ port, method: 'GET', reqPath: '/__scan/hold' });
      assert.equal(rGetHold.status, 405);
      const rGetStop = await httpReq({ port, method: 'GET', reqPath: '/__scan/stop' });
      assert.equal(rGetStop.status, 405);

      // 3) 正常访问 /__scan/catalog 和 /__scan/hits.json（含 ETag 304）
      const rCat = await httpReq({ port, reqPath: '/__scan/catalog' });
      assert.equal(rCat.status, 200);
      assert.deepEqual(JSON.parse(rCat.text).provinces, ['广西']);

      const rHits = await httpReq({ port, reqPath: '/__scan/hits.json' });
      assert.equal(rHits.status, 200);
      assert.ok(rHits.headers.etag);
      const r304 = await httpReq({ port, reqPath: '/__scan/hits.json', headers: { 'if-none-match': rHits.headers.etag } });
      assert.equal(r304.status, 304);

      // 4) GET /__scan/selfcheck & /__scan/config 真实调用不报 500
      const rSelf = await httpReq({ port, reqPath: '/__scan/selfcheck' });
      assert.equal(rSelf.status, 200);
      const selfJson = JSON.parse(rSelf.text);
      assert.equal(selfJson.ok, true);
      assert.ok(['ok', 'warn', 'bad'].includes(selfJson.rank));

      const rCfg = await httpReq({ port, reqPath: '/__scan/config' });
      assert.equal(rCfg.status, 200);
      assert.ok(Array.isArray(JSON.parse(rCfg.text).tasks));

      // 4.5) 面板拆出的 CSS 与子模块脚本正常下发，并拒绝路径穿越
      const rCss = await httpReq({ port, reqPath: '/__scan/style.css' });
      assert.equal(rCss.status, 200);
      assert.match(rCss.headers['content-type'], /text\/css/);
      assert.ok(rCss.text.includes('#__scan_panel'));

      for (const modName of ['utils.js', 'seller.js', 'notify-ui.js', 'settings.js', 'list.js']) {
        const rMod = await httpReq({ port, reqPath: '/__scan/panel/' + modName });
        assert.equal(rMod.status, 200, modName + ' 应返回 200');
        assert.match(rMod.headers['content-type'], /javascript/);
      }
      const rTrav = await httpReq({ port, reqPath: '/__scan/panel/..%2Fmonitor.cjs' });
      assert.equal(rTrav.status, 404);
      const rMiss = await httpReq({ port, reqPath: '/__scan/panel/does-not-exist.js' });
      assert.equal(rMiss.status, 404);

      // 5) POST /__scan/read 真实修改 rt.hits 并触发防抖落盘
      const rRead = await httpReq({
        port,
        method: 'POST',
        reqPath: '/__scan/read',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + port },
        body: JSON.stringify({ itemId: 'it1' })
      });
      assert.equal(rRead.status, 200);
      assert.equal(JSON.parse(rRead.text).marked, 1);
      assert.equal(hits[0].read, true);
      assert.equal(writeScheduled, 1);
    } finally {
      await srvMod.closeServer();
    }
  });
});
