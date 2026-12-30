'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const notifyLayer = require('../notify.cjs');
const priceMemory = require('../price-memory.cjs');
const { createScanner, sigOfTask, isNightHour, effectiveInterval, decideWindowCatchup, nextWinCoveredFrom } = require('../src/scanner.cjs');
const { createStorage } = require('../src/storage.cjs');

function makeTempScanner(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-scanner-test-'));
  const st = createStorage({ dataDir: dir, silentConsole: true });
  const o = extra || {};
  const cfg = o.cfg || {
    tasks: [],
    seedMaxAgeHours: 24,
    notify: {
      enabled: true,
      priceDropNotify: true,
      priceDropPct: 0.03,
      channels: {
        bark: { enabled: true, url: 'https://api.day.app/SECRET_KEY_123456' },
        feishu: { enabled: false, webhook: 'https://open.feishu.cn/hook/abc', secret: 'mysec' }
      }
    }
  };
  let hits = o.hits || [];
  const seen = o.seen || {};
  const scanner = createScanner({
    DATA: dir,
    DESCCF: path.join(dir, 'desc-cache.json'),
    HITSF: path.join(dir, 'hits.json'),
    SEENF: path.join(dir, 'seen.json'),
    WORDF: path.join(dir, 'word-hits.json'),
    CATALOG: { quickFilters: [], sorts: [], priceSorts: [] },
    TASK_STATUS: {},
    cfg,
    freshInfo: {},
    bstate: { pageMeta: {}, lastSearchMeta: {}, staleRounds: 0, sessionRebuilds: 0 },
    throttle: { level: 0, until: 0, reason: '', count: 0 },
    seen,
    descCache: {},
    notifyLayer,
    priceMemory,
    rt: {
      get baselineDone() { return true; }, set baselineDone(_v) {},
      get hits() { return hits; }, set hits(v) { hits = v; },
      get lastUpdate() { return ''; }, set lastUpdate(_v) {},
      get netErrRounds() { return 0; }, set netErrRounds(_v) {},
      get signFailRounds() { return 0; }, set signFailRounds(_v) {},
      get tokenFail() { return 0; }, set tokenFail(_v) {},
      get tokenWarn() { return false; }, set tokenWarn(_v) {},
      get writeRound() { return 0; }, set writeRound(_v) {},
      get holdOn() { return false; },
      get stop() { return false; }
    },
    log: () => {},
    readJSON: st.readJSON,
    writeJSON: st.writeJSON,
    capHits: st.capHits,
    parsePublishAt: st.parsePublishAt,
    publishMsOf: st.publishMsOf,
    sleep: async () => {},
    nap: async () => {},
    isNetErr: () => false,
    netErrBrief: (m) => String(m || ''),
    holdSet: () => {},
    withPageLock: (_l, fn) => fn(),
    ensurePage: async () => null,
    callSearch: async () => [],
    getDesc: async () => null,
    saveCookies: async () => 0,
    checkLogin: async () => {},
    closeBrowserQuiet: async () => {},
    bringPageToFront: async () => {},
    screenshotPage: async () => false,
    pageLooksChallenged: async () => false,
    detectShortfall: () => null,
    detectShortfallForBaseline: () => null,
    localFilter: () => true,
    blockWordsOf: () => [],
    computeSellerSuspects: () => [],
    sellerIntroLooksShop: () => false,
    sellerNameLooksShop: () => false,
    resetDropStats: () => {},
    dropStatsLine: () => '',
    dropPassLine: () => '',
    noteWordHit: () => {},
    pruneWordHits: () => {},
    getWordHits: () => ({}),
    setSellerBlockSilent: () => {},
    getSellerBlockSilentCount: () => 0
  });
  return { dir, cfg, seen, getHits: () => hits, scanner, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('src/scanner.cjs · 任务签名与基线时效闸门', () => {
  it('sigOfTask 不因 publishDays 或空 cpvFilters 误判条件变更', () => {
    const t1 = { keyword: '苹果', minPrice: 500, maxPrice: 3000, province: '广西', city: '桂林', sort: 'default', publishDays: 0 };
    const t2 = { ...t1, publishDays: 7, cpvFilters: {} };
    const t3 = { ...t1, cpvFilters: { '10': ['20'] } };
    assert.equal(sigOfTask(t1), sigOfTask(t2));
    assert.notEqual(sigOfTask(t1), sigOfTask(t3));
  });

  it('isNightHour 与 effectiveInterval 正确处理普通夜间与跨午夜区间', () => {
    // 00:00-07:00
    assert.equal(isNightHour(0, 0, 7), true);
    assert.equal(isNightHour(3, 0, 7), true);
    assert.equal(isNightHour(7, 0, 7), false);
    assert.equal(isNightHour(23, 0, 7), false);
    // 23:00-07:00（跨午夜）
    assert.equal(isNightHour(23, 23, 7), true);
    assert.equal(isNightHour(2, 23, 7), true);
    assert.equal(isNightHour(8, 23, 7), false);
    // start===end 视为关闭
    assert.equal(isNightHour(2, 2, 2), false);

    const cfg = { intervalSeconds: 300, nightSlowEnabled: true, nightStartHour: 0, nightEndHour: 7, nightIntervalSeconds: 1080 };
    const at2am = effectiveInterval(cfg, new Date(2026, 11, 22, 2, 30, 0));
    const at2pm = effectiveInterval(cfg, new Date(2026, 11, 22, 14, 30, 0));
    assert.equal(at2am.inNight, true);
    assert.equal(at2am.intervalSeconds, 1080);
    assert.equal(at2pm.inNight, false);
    assert.equal(at2pm.intervalSeconds, 300);

    const off = effectiveInterval({ ...cfg, nightSlowEnabled: false }, new Date(2026, 11, 22, 2, 30, 0));
    assert.equal(off.inNight, false);
    assert.equal(off.intervalSeconds, 300);
  });

  it('seedAgeKeep 保留时效内与无时间戳商品，筛掉超期老货', () => {
    const env = makeTempScanner();
    try {
      const now = Date.now();
      const res = env.scanner.seedAgeKeep({}, [
        { itemId: 'fresh', publishTime: now - 2 * 3600000 },
        { itemId: 'old', publishTime: now - 48 * 3600000 },
        { itemId: 'unknown', publishTime: 0 }
      ]);
      assert.equal(res.dropped, 1);
      assert.deepEqual(res.keep.map((x) => x.itemId), ['fresh', 'unknown']);
    } finally {
      env.cleanup();
    }
  });
});

describe('src/scanner.cjs · 推送配置掩码、合并与商贩名单管理', () => {
  it('notifyConfigForPanel 掩码凭据不回传明文，mergeNotifyConfig 留空保留旧值并支持 __clear', () => {
    const env = makeTempScanner();
    try {
      const masked = env.scanner.notifyConfigForPanel(env.cfg.notify);
      assert.equal(masked.channels.bark.url.filled, true);
      assert.ok(masked.channels.bark.url.len > 10);
      assert.equal(typeof masked.channels.bark.url, 'object'); // 绝不回传明文字符串

      // 提交空串 → 保留原 Bark 密钥；__clear 精准清除飞书 secret 但保留 webhook
      const merged = env.scanner.mergeNotifyConfig({
        enabled: true,
        channels: {
          bark: { enabled: true, url: '' },
          feishu: { enabled: false, webhook: '', secret: '', __clear: ['secret'] }
        }
      });
      assert.equal(merged.channels.bark.url, 'https://api.day.app/SECRET_KEY_123456');
      assert.equal(merged.channels.feishu.webhook, 'https://open.feishu.cn/hook/abc');
      assert.equal(merged.channels.feishu.secret, '');
    } finally {
      env.cleanup();
    }
  });

  it('sellerBlockAdd / sellerBlocked / sellerBlockClearHidden / sellerBlockDel 完整闭环', () => {
    const env = makeTempScanner();
    try {
      assert.equal(env.scanner.sellerBlockAdd([{ sellerId: 's1', name: '测试商贩', rate: '95%', deals: 80 }]), 1);
      assert.equal(env.scanner.sellerBlockAdd([{ sellerId: 's1', name: '测试商贩' }]), 0);
      assert.ok(env.scanner.sellerBlocked({ sellerId: 's1' }));
      assert.ok(env.scanner.sellerBlocked({ seller: '测试商贩' }));

      env.scanner.sellerBlocklist.s1.hidden = [{ itemId: 'h1' }, { itemId: 'h2' }];
      const cleared = env.scanner.sellerBlockClearHidden();
      assert.deepEqual(cleared, { items: 2, sellers: 1 });
      assert.deepEqual(env.scanner.sellerBlocklist.s1.hidden, []);

      assert.equal(env.scanner.sellerBlockDel(['s1']), 1);
      assert.equal(env.scanner.sellerBlocked({ sellerId: 's1' }), null);
    } finally {
      env.cleanup();
    }
  });

  it('pruneSeen 清理过期条目但绝对保留仍在 hits 中展示的商品', () => {
    const now = Date.now();
    const veryOld = now - 120 * 86400000;
    const env = makeTempScanner({
      hits: [{ itemId: 'still_in_hits' }],
      seen: {
        still_in_hits: veryOld,
        expired_noise: veryOld,
        recent_item: now - 3600000
      }
    });
    try {
      env.scanner.pruneSeen();
      assert.ok(env.seen.still_in_hits);
      assert.ok(env.seen.recent_item);
      assert.equal(env.seen.expired_noise, undefined);
    } finally {
      env.cleanup();
    }
  });

  it('scanOnce 完整跑通一轮（抓取→过滤→入库→publishFreshInfo→无未定义变量异常）', async () => {
    const now = Date.now();
    let tokenWarnVal = false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-scanonce-test-'));
    const st = createStorage({ dataDir: dir, silentConsole: true });
    let hits = [];
    const seen = {};
    const freshInfo = { loginUnb: '12345', loginBad: false };
    const cfg = {
      tasks: [{ name: '测试任务', keyword: '显卡', enabled: true, rowsPerPage: 30 }],
      maxPages: 1,
      incrementalPages: 1,
      deepSweep: false,
      freshMaxAgeHours: 24,
      showExistingOnFirstRun: true,
      notify: { enabled: false }
    };
    const scanner = createScanner({
      DATA: dir,
      DESCCF: path.join(dir, 'desc-cache.json'),
      HITSF: path.join(dir, 'hits.json'),
      SEENF: path.join(dir, 'seen.json'),
      WORDF: path.join(dir, 'word-hits.json'),
      CATALOG: { quickFilters: [], sorts: [], priceSorts: [] },
      TASK_STATUS: {},
      cfg,
      freshInfo,
      bstate: { pageMeta: { rows: 1, requested: 30, declared: 1 }, lastSearchMeta: { rows: 1, requested: 30, declared: 1 }, staleRounds: 0, sessionRebuilds: 0 },
      throttle: { level: 0, until: 0, reason: '', count: 0 },
      seen,
      descCache: {},
      notifyLayer,
      priceMemory,
      rt: {
        get baselineDone() { return true; }, set baselineDone(_v) {},
        get hits() { return hits; }, set hits(v) { hits = v; },
        get lastUpdate() { return ''; }, set lastUpdate(_v) {},
        get netErrRounds() { return 0; }, set netErrRounds(_v) {},
        get signFailRounds() { return 0; }, set signFailRounds(_v) {},
        get tokenFail() { return 0; }, set tokenFail(_v) {},
        get tokenWarn() { return tokenWarnVal; }, set tokenWarn(v) { tokenWarnVal = v; },
        get writeRound() { return 0; }, set writeRound(_v) {},
        get holdOn() { return false; },
        get stop() { return false; }
      },
      log: () => {},
      readJSON: st.readJSON,
      writeJSON: st.writeJSON,
      capHits: st.capHits,
      parsePublishAt: st.parsePublishAt,
      publishMsOf: st.publishMsOf,
      sleep: async () => {},
      nap: async () => {},
      isNetErr: () => false,
      netErrBrief: (m) => String(m || ''),
      holdSet: () => {},
      withPageLock: (_l, fn) => fn(),
      ensurePage: async () => null,
      callSearch: async () => ([{
        itemId: 'gpu_1',
        task: '测试任务',
        keyword: '显卡',
        title: 'RTX4070 自用九九新',
        price: 3200,
        priceText: '¥3200',
        area: '桂林',
        seller: '个人卖家',
        sellerId: 'u_1',
        publishTime: now - 120000,
        publishTimeAdjusted: now - 120000,
        publishAt: st.fmtPublishAt(now - 120000),
        ageMinutes: 2,
        url: 'https://www.goofish.com/item?id=gpu_1',
        foundAt: new Date(now).toISOString()
      }]),
      getDesc: async () => null,
      saveCookies: async () => 0,
      checkLogin: async () => {},
      closeBrowserQuiet: async () => {},
      bringPageToFront: async () => {},
      screenshotPage: async () => false,
      pageLooksChallenged: async () => false,
      detectShortfall: () => null,
      detectShortfallForBaseline: () => null,
      localFilter: () => true,
      blockWordsOf: () => [],
      computeSellerSuspects: () => [],
      sellerIntroLooksShop: () => false,
      sellerNameLooksShop: () => false,
      resetDropStats: () => {},
      dropStatsLine: () => '',
      dropPassLine: () => '',
      noteWordHit: () => {},
      pruneWordHits: () => {},
      getWordHits: () => ({}),
      setSellerBlockSilent: () => {},
      getSellerBlockSilentCount: () => 0
    });
    try {
      const res = await scanner.scanOnce();
      assert.equal(res.fresh, 1);
      assert.equal(res.pagesFetched, 4);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].itemId, 'gpu_1');
      assert.equal(tokenWarnVal, false);
      assert.equal(freshInfo.tokenAlert, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pruneSellerProfiles 超上限时按最旧淘汰，且绝对保护已屏蔽与列表内卖家', () => {
    const { scanner, dir } = makeTempScanner({
      hits: [{ itemId: 'h1', sellerId: 'in_hit' }]
    });
    try {
      scanner.sellerBlockAdd([{ sellerId: 'in_block', name: '已屏蔽卖家' }]);
      // 塞入 120 个卖家档案：in_hit / in_block 时间戳最旧，其余 118 个按时间递增
      scanner.sellerProfiles.in_hit = { items: 5, at: 1 };
      scanner.sellerProfiles.in_block = { items: 80, at: 2 };
      for (let i = 0; i < 118; i++) {
        scanner.sellerProfiles['old_' + i] = { items: 1, at: 1000 + i };
      }
      const dropped = scanner.pruneSellerProfiles(100);
      assert.equal(dropped, 20);
      assert.equal(Object.keys(scanner.sellerProfiles).length, 100);
      assert.ok(scanner.sellerProfiles.in_hit, '当前命中里的卖家档案不可被淘汰');
      assert.ok(scanner.sellerProfiles.in_block, '已屏蔽名单里的卖家档案不可被淘汰');
      assert.equal(scanner.sellerProfiles.old_0, undefined, '最旧的未受保护档案应被淘汰');
      assert.ok(scanner.sellerProfiles.old_117, '最新的档案应保留');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scanOnce 自动屏蔽第一档铁证商贩、不进列表、支持解除屏蔽并记住放行白名单', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-autoblock-test-'));
    const st = createStorage({ dataDir: dir, silentConsole: true });
    const now = Date.now();
    const cfg = {
      tasks: [{ name: '测试任务', keyword: '苹果', enabled: true, maxPrice: 2000 }],
      incrementalPages: 1,
      deepSweep: false,
      freshMaxAgeHours: 24,
      showExistingOnFirstRun: true,
      autoBlockSellers: true,
      autoBlockHardShops: true,
      notify: { enabled: false, channels: {} }
    };
    let hits = [];
    const seen = {};
    const mkItem = (id, sellerId, seller, title) => ({
      itemId: id, task: '测试任务', keyword: '苹果', title,
      price: 900, priceText: '¥900', area: '桂林', seller, sellerId,
      publishTime: now - 60000, publishTimeAdjusted: now - 60000,
      publishAt: st.fmtPublishAt(now - 60000), ageMinutes: 1,
      url: 'https://www.goofish.com/item?id=' + id, foundAt: new Date(now).toISOString()
    });
    const batch = [
      mkItem('good_1', 'u_good', '普通个人', '自用苹果xsmax 256g 无拆修'),
      mkItem('bad_bq', 'u_bq', '屋檐下的小欣子', '个人闲置xsmax 256g 成色好'),
      mkItem('bad_word', 'u_word', '呆萌布偶', '急出xsmax 256g，发货前提供实拍视频，顺丰补差'),
      mkItem('bad_name', 'u_name', '馨馨iPhone小店', '闲置自用xsmax 256g')
    ];
    let roundItems = batch;
    const scanner = createScanner({
      DATA: dir,
      DESCCF: path.join(dir, 'desc-cache.json'),
      HITSF: path.join(dir, 'hits.json'),
      SEENF: path.join(dir, 'seen.json'),
      WORDF: path.join(dir, 'word-hits.json'),
      CATALOG: { quickFilters: [], sorts: [], priceSorts: [] },
      TASK_STATUS: {},
      cfg,
      freshInfo: {},
      bstate: { pageMeta: {}, lastSearchMeta: {}, staleRounds: 0, sessionRebuilds: 0 },
      throttle: { level: 0, until: 0, reason: '', count: 0 },
      seen,
      descCache: {},
      notifyLayer,
      priceMemory,
      rt: {
        get baselineDone() { return true; }, set baselineDone(_v) {},
        get hits() { return hits; }, set hits(v) { hits = v; },
        get lastUpdate() { return ''; }, set lastUpdate(_v) {},
        get netErrRounds() { return 0; }, set netErrRounds(_v) {},
        get signFailRounds() { return 0; }, set signFailRounds(_v) {},
        get tokenFail() { return 0; }, set tokenFail(_v) {},
        get tokenWarn() { return false; }, set tokenWarn(_v) {},
        get writeRound() { return 0; }, set writeRound(_v) {},
        get holdOn() { return false; },
        get stop() { return false; }
      },
      log: () => {},
      readJSON: st.readJSON,
      writeJSON: st.writeJSON,
      capHits: st.capHits,
      parsePublishAt: st.parsePublishAt,
      publishMsOf: st.publishMsOf,
      sleep: async () => {},
      nap: async () => {},
      isNetErr: () => false,
      netErrBrief: (m) => String(m || ''),
      holdSet: () => {},
      withPageLock: (_l, fn) => fn(),
      ensurePage: async () => null,
      callSearch: async (_task, pg) => (pg === 1 ? roundItems : []),
      getDesc: async () => null,
      saveCookies: async () => 0,
      checkLogin: async () => {},
      closeBrowserQuiet: async () => {},
      bringPageToFront: async () => {},
      screenshotPage: async () => false,
      pageLooksChallenged: async () => false,
      detectShortfall: () => null,
      detectShortfallForBaseline: () => null,
      localFilter: (_task, it) => !scanner.sellerBlocked(it),
      blockWordsOf: () => [],
      computeSellerSuspects: () => [],
      sellerIntroLooksShop: () => false,
      sellerNameLooksShop: () => false,
      resetDropStats: () => {},
      dropStatsLine: () => '',
      dropPassLine: () => '',
      noteWordHit: () => {},
      pruneWordHits: () => {},
      getWordHits: () => ({}),
      setSellerBlockSilent: () => {},
      getSellerBlockSilentCount: () => 0
    });
    // 预置 u_bq 为平台认证个体工商户
    scanner.sellerProfiles.u_bq = { items: 39, rates: 495, lvl: 'L6', bq: 'selfEmployed', intro: '', at: now };
    try {
      const r1 = await scanner.scanOnce();
      assert.equal(r1.fresh, 1, '只有正常个人卖家的 1 条应进入列表');
      assert.deepEqual(hits.map((x) => x.itemId), ['good_1']);
      assert.equal(scanner.sellerBlocklist.u_bq.why, '自动:个体工商户');
      assert.equal(scanner.sellerBlocklist.u_bq.auto, true);
      assert.equal(scanner.sellerBlocklist.u_bq.hidden.length, 1);
      assert.match(scanner.sellerBlocklist.u_word.why, /^自动:商贩硬行话/);
      assert.equal(scanner.sellerBlocklist.u_name.why, '自动:强商家昵称');

      // 用户手动解除 u_word 屏蔽后，记入放行白名单，下一轮扫到同一卖家不再被自动重拉黑
      scanner.sellerBlockDel(['u_word']);
      assert.equal(scanner.sellerBlocklist.u_word, undefined);
      assert.ok(scanner.sellerAllowlist.u_word > 0, '手动解除自动屏蔽的卖家应进入放行白名单');

      roundItems = [mkItem('bad_word_2', 'u_word', '呆萌布偶', '又发一台xsmax，发货前提供实拍视频')];
      const r2 = await scanner.scanOnce();
      assert.equal(r2.fresh, 1, '放行白名单里的卖家下一轮不应再被自动屏蔽');
      assert.equal(scanner.sellerBlocklist.u_word, undefined);

      // 关闭开关 autoBlockHardShops=false 时，铁证商贩也不再自动屏蔽
      cfg.autoBlockHardShops = false;
      roundItems = [mkItem('bad_new', 'u_new_shop', '华强数码工作机', '不撕标 7天无理由退换')];
      const r3 = await scanner.scanOnce();
      assert.equal(r3.fresh, 1);
      assert.equal(scanner.sellerBlocklist.u_new_shop, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('基线第 1 页撞 RGV587 时绝不把进度重置回第 1 页，且掉登录弹窗时自动暂停不弹滑块窗口', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-rgv-regress-'));
    const st = createStorage({ dataDir: dir, silentConsole: true });
    const task = { name: '基线任务', keyword: '苹果', enabled: true };
    const sig = sigOfTask(task);
    // 预置基线进度已在第 33 页
    st.writeJSON(path.join(dir, 'deep-progress.json'), {
      基线任务: { sig, nextPage: 33, maxPages: 50, at: new Date().toISOString() }
    });
    st.writeJSON(path.join(dir, 'seed-pending.json'), { 基线任务: 1 });

    let holdCalled = null;
    const freshInfo = {};
    const bstate = { pageMeta: {}, lastSearchMeta: {}, staleRounds: 0, sessionRebuilds: 0, VISIBLE_OVERRIDE: false, manualVerify: false };
    const cfg = { tasks: [task], deepSweep: true, deepMaxPages: 50, deepPagesPerRound: 3, notify: { enabled: false, channels: {} } };
    const scanner = createScanner({
      DATA: dir,
      DESCCF: path.join(dir, 'desc-cache.json'),
      HITSF: path.join(dir, 'hits.json'),
      SEENF: path.join(dir, 'seen.json'),
      WORDF: path.join(dir, 'word-hits.json'),
      CATALOG: { quickFilters: [], sorts: [], priceSorts: [] },
      TASK_STATUS: {},
      cfg,
      freshInfo,
      bstate,
      throttle: { level: 0, until: 0, reason: '', count: 0 },
      seen: {},
      descCache: {},
      notifyLayer,
      priceMemory,
      rt: {
        get baselineDone() { return true; }, set baselineDone(_v) {},
        get hits() { return []; }, set hits(_v) {},
        get lastUpdate() { return ''; }, set lastUpdate(_v) {},
        get netErrRounds() { return 0; }, set netErrRounds(_v) {},
        get signFailRounds() { return 0; }, set signFailRounds(_v) {},
        get tokenFail() { return 0; }, set tokenFail(_v) {},
        get tokenWarn() { return false; }, set tokenWarn(_v) {},
        get writeRound() { return 0; }, set writeRound(_v) {},
        get holdOn() { return false; },
        get stop() { return false; }
      },
      log: () => {},
      readJSON: st.readJSON,
      writeJSON: st.writeJSON,
      capHits: st.capHits,
      parsePublishAt: st.parsePublishAt,
      publishMsOf: st.publishMsOf,
      sleep: async () => {},
      nap: async () => {},
      isNetErr: () => false,
      netErrBrief: (m) => String(m || ''),
      holdSet: (on, why) => { holdCalled = { on, why }; },
      withPageLock: (_l, fn) => fn(),
      ensurePage: async () => null,
      callSearch: async () => { throw new Error('接口返回: RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试!'); },
      getDesc: async () => null,
      saveCookies: async () => 0,
      checkLogin: async () => {},
      closeBrowserQuiet: async () => {},
      bringPageToFront: async () => {},
      screenshotPage: async () => false,
      pageLooksChallenged: async () => true,
      pageLooksLoggedOut: async () => true,
      detectShortfall: () => null,
      detectShortfallForBaseline: () => null,
      localFilter: () => true,
      blockWordsOf: () => [],
      computeSellerSuspects: () => [],
      sellerIntroLooksShop: () => false,
      sellerNameLooksShop: () => false,
      resetDropStats: () => {},
      dropStatsLine: () => '',
      dropPassLine: () => '',
      noteWordHit: () => {},
      pruneWordHits: () => {},
      getWordHits: () => ({}),
      setSellerBlockSilent: () => {},
      getSellerBlockSilentCount: () => 0
    });
    try {
      await scanner.scanOnce();
      const prog = st.readJSON(path.join(dir, 'deep-progress.json'), {});
      assert.equal(prog.基线任务.nextPage, 33, '第 1 页撞 RGV587 时绝不能把第 33 页进度重置回 1');
      assert.equal(freshInfo.loginBad, true, '页面弹登录框时应标为登录失效');
      assert.equal(bstate.manualVerify, false, '掉登录时不应进入滑块验证循环');
      assert.equal(bstate.VISIBLE_OVERRIDE, false, '掉登录时不应切出可见浏览器窗口');
      assert.ok(holdCalled && holdCalled.on === true, '掉登录时应自动暂停扫描');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('FAIL_SYS_SESSION_EXPIRED 时先尝试静默续签；若首页明确要求扫码则立刻暂停提醒', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-sess-refresh-'));
    const st = createStorage({ dataDir: dir, silentConsole: true });
    let refreshResult = { attempted: true, ok: true, changed: true };
    let refreshCalls = 0;
    let tokenFail = 0;
    let holdCalled = null;
    const freshInfo = {};
    const scanner = createScanner({
      DATA: dir,
      DESCCF: path.join(dir, 'desc-cache.json'),
      HITSF: path.join(dir, 'hits.json'),
      SEENF: path.join(dir, 'seen.json'),
      WORDF: path.join(dir, 'word-hits.json'),
      CATALOG: { quickFilters: [], sorts: [], priceSorts: [] },
      TASK_STATUS: {},
      cfg: { tasks: [{ name: '测试任务', keyword: '苹果', enabled: true }], deepSweep: false, notify: { enabled: false, channels: {} } },
      freshInfo,
      bstate: { pageMeta: {}, lastSearchMeta: {}, staleRounds: 0, sessionRebuilds: 0 },
      throttle: { level: 0, until: 0, reason: '', count: 0 },
      seen: {},
      descCache: {},
      notifyLayer,
      priceMemory,
      rt: {
        get baselineDone() { return true; }, set baselineDone(_v) {},
        get hits() { return []; }, set hits(_v) {},
        get lastUpdate() { return ''; }, set lastUpdate(_v) {},
        get netErrRounds() { return 0; }, set netErrRounds(_v) {},
        get signFailRounds() { return 0; }, set signFailRounds(_v) {},
        get tokenFail() { return tokenFail; }, set tokenFail(v) { tokenFail = v; },
        get tokenWarn() { return false; }, set tokenWarn(_v) {},
        get writeRound() { return 0; }, set writeRound(_v) {},
        get holdOn() { return false; },
        get stop() { return false; }
      },
      log: () => {},
      readJSON: st.readJSON,
      writeJSON: st.writeJSON,
      capHits: st.capHits,
      parsePublishAt: st.parsePublishAt,
      publishMsOf: st.publishMsOf,
      sleep: async () => {},
      nap: async () => {},
      isNetErr: () => false,
      netErrBrief: (m) => String(m || ''),
      holdSet: (on, why) => { holdCalled = { on, why }; },
      withPageLock: (_l, fn) => fn(),
      ensurePage: async () => null,
      callSearch: async () => { throw new Error('接口返回: FAIL_SYS_SESSION_EXPIRED::Session过期'); },
      getDesc: async () => null,
      saveCookies: async () => 0,
      checkLogin: async () => {},
      closeBrowserQuiet: async () => {},
      bringPageToFront: async () => {},
      screenshotPage: async () => false,
      pageLooksChallenged: async () => false,
      pageLooksLoggedOut: async () => false,
      trySilentSessionRefresh: async () => { refreshCalls++; return refreshResult; },
      detectShortfall: () => null,
      detectShortfallForBaseline: () => null,
      localFilter: () => true,
      blockWordsOf: () => [],
      computeSellerSuspects: () => [],
      sellerIntroLooksShop: () => false,
      sellerNameLooksShop: () => false,
      resetDropStats: () => {},
      dropStatsLine: () => '',
      dropPassLine: () => '',
      noteWordHit: () => {},
      pruneWordHits: () => {},
      getWordHits: () => ({}),
      setSellerBlockSilent: () => {},
      getSellerBlockSilentCount: () => 0
    });
    try {
      // 1) 首次静默续签成功：不立刻累加 tokenFail，留给下一轮验证
      await scanner.scanOnce();
      assert.equal(refreshCalls, 1);
      assert.equal(tokenFail, 0);
      assert.equal(holdCalled, null);

      // 2) 若首页明确要求扫码：立刻标 loginBad + loginImmediateAlert 并自动暂停
      refreshResult = { attempted: true, ok: false, loggedOut: true };
      await scanner.scanOnce();
      assert.equal(freshInfo.loginBad, true);
      assert.equal(freshInfo.loginImmediateAlert, true);
      assert.ok(holdCalled && holdCalled.on === true);

      // 3) 扫码成功后调用 clearStaleLoginErrors 立刻清掉旧的登录过期报错红字
      const cleared = scanner.clearStaleLoginErrors();
      assert.equal(cleared, 1);
      assert.equal(freshInfo.note, '');
      assert.equal(freshInfo.tokenAlert, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catchupMinGapHours=0 真正关闭停机空窗补抓，不往回翻第 2 页', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-nocatchup-'));
    const st = createStorage({ dataDir: dir, silentConsole: true });
    const now = Date.now();
    const task = { name: '测试任务', keyword: '苹果', enabled: true };
    const sig = sigOfTask(task);
    st.writeJSON(path.join(dir, 'scan-watermark.json'), {
      测试任务: { sig, newestMs: now - 3 * 3600000, catchupNextPage: 5, toMs: now - 1000, at: new Date(now - 3 * 3600000).toISOString() }
    });
    const fetchedPages = [];
    const scanner = createScanner({
      DATA: dir,
      DESCCF: path.join(dir, 'desc-cache.json'),
      HITSF: path.join(dir, 'hits.json'),
      SEENF: path.join(dir, 'seen.json'),
      WORDF: path.join(dir, 'word-hits.json'),
      CATALOG: { quickFilters: [], sorts: [], priceSorts: [] },
      TASK_STATUS: {},
      cfg: { tasks: [task], deepSweep: false, incrementalPages: 1, catchupMinGapHours: 0, notify: { enabled: false, channels: {} } },
      freshInfo: {},
      bstate: { pageMeta: {}, lastSearchMeta: {}, staleRounds: 0, sessionRebuilds: 0 },
      throttle: { level: 0, until: 0, reason: '', count: 0 },
      seen: {},
      descCache: {},
      notifyLayer,
      priceMemory,
      rt: {
        get baselineDone() { return true; }, set baselineDone(_v) {},
        get hits() { return []; }, set hits(_v) {},
        get lastUpdate() { return ''; }, set lastUpdate(_v) {},
        get netErrRounds() { return 0; }, set netErrRounds(_v) {},
        get signFailRounds() { return 0; }, set signFailRounds(_v) {},
        get tokenFail() { return 0; }, set tokenFail(_v) {},
        get tokenWarn() { return false; }, set tokenWarn(_v) {},
        get writeRound() { return 0; }, set writeRound(_v) {},
        get holdOn() { return false; },
        get stop() { return false; }
      },
      log: () => {},
      readJSON: st.readJSON,
      writeJSON: st.writeJSON,
      capHits: st.capHits,
      parsePublishAt: st.parsePublishAt,
      publishMsOf: st.publishMsOf,
      sleep: async () => {},
      nap: async () => {},
      isNetErr: () => false,
      netErrBrief: (m) => String(m || ''),
      holdSet: () => {},
      withPageLock: (_l, fn) => fn(),
      ensurePage: async () => null,
      callSearch: async (_t, pg) => {
        fetchedPages.push(pg);
        return [{ itemId: 'p' + pg, task: '测试任务', keyword: '苹果', title: '自用苹果14', price: 1000, priceText: '¥1000', area: '桂林', seller: '个人', sellerId: 'u1', publishTime: now - 60000, publishTimeAdjusted: now - 60000, publishAt: st.fmtPublishAt(now - 60000) }];
      },
      getDesc: async () => null,
      saveCookies: async () => 0,
      checkLogin: async () => {},
      closeBrowserQuiet: async () => {},
      bringPageToFront: async () => {},
      screenshotPage: async () => false,
      pageLooksChallenged: async () => false,
      pageLooksLoggedOut: async () => false,
      detectShortfall: () => null,
      detectShortfallForBaseline: () => null,
      localFilter: () => true,
      blockWordsOf: () => [],
      computeSellerSuspects: () => [],
      sellerIntroLooksShop: () => false,
      sellerNameLooksShop: () => false,
      resetDropStats: () => {},
      dropStatsLine: () => '',
      dropPassLine: () => '',
      noteWordHit: () => {},
      pruneWordHits: () => {},
      getWordHits: () => ({}),
      setSellerBlockSilent: () => {},
      getSellerBlockSilentCount: () => 0
    });
    try {
      await scanner.scanOnce();
      assert.deepEqual(fetchedPages, [1], 'catchupMinGapHours=0 时只应抓第 1 页，绝不往回补抓');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('decideWindowCatchup / nextWinCoveredFrom 边界判定（平时0额外请求、断档单轮封顶、热词冷却）', () => {
    const now = 1800000000000;
    const H = 3600000;
    // 1. 关闭（0=全部）
    assert.equal(decideWindowCatchup({ nowMs: now, viewWindowHours: 0, p1OldestMs: now - 2 * H }).active, false);
    // 2. 第 1 页本身已经覆盖 6 小时 → 不补翻
    const p1Cov = decideWindowCatchup({ nowMs: now, viewWindowHours: 6, p1OldestMs: now - 7 * H });
    assert.equal(p1Cov.active, false);
    assert.equal(p1Cov.reason, 'p1_covered');
    // 3. 持续挂机 / 刚重启：第 1 页接上上轮 newestMs 且连续覆盖已到 6 小时前 → 0 额外请求
    const already = decideWindowCatchup({
      nowMs: now,
      viewWindowHours: 6,
      p1OldestMs: now - 2 * H,
      wmBefore: { newestMs: now - 0.1 * H, winCoveredFromMs: now - 8 * H }
    });
    assert.equal(already.active, false);
    assert.equal(already.reason, 'already_covered');
    // 4. 停机 10 小时再开机：无重叠 → 触发单轮补齐，且硬封顶不超过 5 页
    const gap = decideWindowCatchup({
      nowMs: now,
      viewWindowHours: 6,
      maxPages: 99,
      p1OldestMs: now - 2 * H,
      wmBefore: { newestMs: now - 10 * H, winCoveredFromMs: now - 20 * H }
    });
    assert.equal(gap.active, true);
    assert.equal(gap.reason, 'gap_fill');
    assert.equal(gap.maxPages, 5);
    // 5. 热词兜底：10 分钟前刚补过 6 小时但 4 页没盖满 → 30 分钟冷却内绝不再翻 4 页
    const cool = decideWindowCatchup({
      nowMs: now,
      viewWindowHours: 6,
      p1OldestMs: now - 0.5 * H,
      wmBefore: { newestMs: now - 0.1 * H, winCoveredFromMs: now - 1 * H, winCatchupAt: now - 10 * 60000, winCatchupHours: 6 }
    });
    assert.equal(cool.active, false);
    assert.equal(cool.reason, 'cooldown');
    // 6. 用户把时间窗从 6 小时切大到 12 小时 → 突破冷却补一轮
    const expand = decideWindowCatchup({
      nowMs: now,
      viewWindowHours: 12,
      p1OldestMs: now - 0.5 * H,
      wmBefore: { newestMs: now - 0.1 * H, winCoveredFromMs: now - 1 * H, winCatchupAt: now - 10 * 60000, winCatchupHours: 6 }
    });
    assert.equal(expand.active, true);
    assert.equal(expand.reason, 'extend_window');
    // 7. nextWinCoveredFrom 连续延伸 vs 断档重置
    assert.equal(nextWinCoveredFrom({ newestMs: now - 1 * H, winCoveredFromMs: now - 8 * H }, now - 2 * H), now - 8 * H);
    assert.equal(nextWinCoveredFrom({ newestMs: now - 10 * H, winCoveredFromMs: now - 20 * H }, now - 2 * H), now - 2 * H);
  });

  it('scanOnce 按时间窗自动补齐：第 3 页盖满 6 小时提前停翻，下一轮恢复只抓第 1 页', async () => {
    const now = Date.now();
    const H = 3600000;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-wincatchup-test-'));
    const st = createStorage({ dataDir: dir, silentConsole: true });
    let fetchedPages = [];
    let hits = [];
    const seen = {};
    const cfg = {
      tasks: [{ name: '测试任务', keyword: '苹果', enabled: true, rowsPerPage: 30 }],
      maxPages: 1,
      incrementalPages: 1,
      deepSweep: false,
      catchupMinGapHours: 0,
      viewWindowHours: 6,
      windowCatchupMaxPages: 4,
      freshMaxAgeHours: 24,
      notify: { enabled: false }
    };
    const scanner = createScanner({
      DATA: dir,
      DESCCF: path.join(dir, 'desc-cache.json'),
      HITSF: path.join(dir, 'hits.json'),
      SEENF: path.join(dir, 'seen.json'),
      WORDF: path.join(dir, 'word-hits.json'),
      CATALOG: { quickFilters: [], sorts: [], priceSorts: [] },
      TASK_STATUS: {},
      cfg,
      freshInfo: { loginUnb: '12345', loginBad: false },
      bstate: { pageMeta: { rows: 1, requested: 30, declared: 1 }, lastSearchMeta: { rows: 1, requested: 30, declared: 1 }, staleRounds: 0, sessionRebuilds: 0 },
      throttle: { level: 0, until: 0, reason: '', count: 0 },
      seen,
      descCache: {},
      notifyLayer,
      priceMemory,
      rt: {
        get baselineDone() { return true; }, set baselineDone(_v) {},
        get hits() { return hits; }, set hits(v) { hits = v; },
        get lastUpdate() { return ''; }, set lastUpdate(_v) {},
        get netErrRounds() { return 0; }, set netErrRounds(_v) {},
        get signFailRounds() { return 0; }, set signFailRounds(_v) {},
        get tokenFail() { return 0; }, set tokenFail(_v) {},
        get tokenWarn() { return false; }, set tokenWarn(_v) {},
        get writeRound() { return 0; }, set writeRound(_v) {},
        get holdOn() { return false; },
        get stop() { return false; }
      },
      log: () => {},
      readJSON: st.readJSON,
      writeJSON: st.writeJSON,
      capHits: st.capHits,
      parsePublishAt: st.parsePublishAt,
      publishMsOf: st.publishMsOf,
      sleep: async () => {},
      nap: async () => {},
      isNetErr: () => false,
      netErrBrief: (m) => String(m || ''),
      holdSet: () => {},
      withPageLock: (_l, fn) => fn(),
      ensurePage: async () => null,
      callSearch: async (_t, pg) => {
        fetchedPages.push(pg);
        const ageH = pg === 1 ? 2 : (pg === 2 ? 4 : 7);
        const pt = now - ageH * H;
        return [{ itemId: 'w_p' + pg, task: '测试任务', keyword: '苹果', title: '自用苹果14', price: 1500, priceText: '¥1500', area: '桂林', seller: '个人', sellerId: 'u' + pg, publishTime: pt, publishTimeAdjusted: pt, publishAt: st.fmtPublishAt(pt) }];
      },
      getDesc: async () => null,
      saveCookies: async () => 0,
      checkLogin: async () => {},
      closeBrowserQuiet: async () => {},
      bringPageToFront: async () => {},
      screenshotPage: async () => false,
      pageLooksChallenged: async () => false,
      pageLooksLoggedOut: async () => false,
      detectShortfall: () => null,
      detectShortfallForBaseline: () => null,
      localFilter: () => true,
      blockWordsOf: () => [],
      computeSellerSuspects: () => [],
      sellerIntroLooksShop: () => false,
      sellerNameLooksShop: () => false,
      resetDropStats: () => {},
      dropStatsLine: () => '',
      dropPassLine: () => '',
      noteWordHit: () => {},
      pruneWordHits: () => {},
      getWordHits: () => ({}),
      setSellerBlockSilent: () => {},
      getSellerBlockSilentCount: () => 0
    });
    try {
      // 第 1 轮：无历史水位线 → 自动补翻到第 3 页（7小时前）覆盖满 6 小时后提前停手（不抓第 4 页）
      await scanner.scanOnce();
      assert.deepEqual(fetchedPages, [1, 2, 3]);
      // 第 2 轮：水位线已连续覆盖到 7 小时前 → 恢复只抓第 1 页
      fetchedPages = [];
      await scanner.scanOnce();
      assert.deepEqual(fetchedPages, [1]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
