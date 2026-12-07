'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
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
});
