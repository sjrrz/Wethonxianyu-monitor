'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createFilter,
  storageWritten,
  matchStorage,
  tagStorage,
  deviceTitle,
  sellerNameLooksShop,
  sellerIntroLooksShop
} = require('../src/filter.cjs');

const REGIONS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'regions.json'), 'utf8'));
const SAMPLE_CATALOG = {
  brands: [
    { v: 'apple', k: ['iphone', '苹果', 'apple'] },
    { v: 'xiaomi', k: ['小米', '红米', 'redmi'] },
    { v: 'huawei', k: ['华为', 'mate', 'pura'] }
  ],
  versions: [
    { v: 'cn', k: ['国行', '大陆'] }
  ]
};

function makeFilter(extra) {
  const opts = extra || {};
  return createFilter({
    regions: REGIONS,
    catalog: SAMPLE_CATALOG,
    getCfg: () => (opts.cfg || { placeholderPriceMax: 10, storageStrict: false, autoBlockSellers: true }),
    getSellerBlocked: opts.getSellerBlocked || (() => null),
    getHits: () => (opts.hits || []),
    getSellerBlocklist: () => (opts.sellerBlocklist || {}),
    getSellerProfiles: () => (opts.sellerProfiles || {}),
    publishMsOf: (h) => Number((h && h.publishTime) || 0)
  });
}

describe('src/filter.cjs · 地区校验 regionOk', () => {
  it('按省/市/区县精确过滤，处理吉林省/吉林市重名与港澳俗称', () => {
    const f = makeFilter();
    const glTask = { province: '广西', city: '桂林', area: '' };
    assert.equal(f.regionOk(glTask, { area: '秀峰区' }), true);
    assert.equal(f.regionOk(glTask, { area: '桂林' }), true);
    assert.equal(f.regionOk(glTask, { area: '南宁' }), false);
    assert.equal(f.regionOk(glTask, { area: '江苏' }), false);

    // 指定区县时不放行同市其他区
    const xfTask = { province: '广西', city: '桂林', area: '秀峰区' };
    assert.equal(f.regionOk(xfTask, { area: '秀峰区' }), true);
    assert.equal(f.regionOk(xfTask, { area: '象山区' }), false);

    // 吉林/长春 不应把“吉林市”误当成“吉林省”放行
    assert.equal(f.regionOk({ province: '吉林', city: '长春' }, { area: '吉林' }), false);
    // 香港俗称归一
    assert.equal(f.regionOk({ province: '香港', city: '' }, { area: '九龙区' }), true);
  });
});

describe('src/filter.cjs · 手机/容量/配件与加价过滤', () => {
  it('容量解析与设备/配件区分准确', () => {
    assert.equal(storageWritten('苹果xr 64gid已退'), true);
    assert.equal(matchStorage('iphone 15 256g 国行', 256), true);
    assert.equal(matchStorage('iphone 15 1tb 国行', 1024), true);
    assert.deepEqual(tagStorage(['256GB', '1TB', '成色好']), [256, 1024]);

    assert.equal(deviceTitle('女大自用苹果x换过一次全新电池平时爱惜使用后盖有一点缝隙'), true);
    assert.equal(deviceTitle('苹果13pro手机壳全新保护套'), false);
    assert.equal(deviceTitle('保护壳13pro全新带发票'), false);
  });

  it('localFilter 放行 12+256 / 16+512 等正常数码商品，拦截真加价帖与占位价', () => {
    const f = makeFilter();
    const task = { keyword: '小米', minPrice: 500, maxPrice: 3999, province: '广西', city: '桂林', cpvFilters: { '1': ['2'] } };

    // 正常数码商品全部放行
    assert.equal(f.localFilter(task, { title: '小米14 12+256 黑色 自用99新', price: 3600, area: '桂林' }), true);
    assert.equal(f.localFilter(task, { title: '华为Mate60 Pro 16+512G 国行', price: 3700, area: '秀峰区' }), true);
    assert.equal(f.localFilter(task, { title: '小米14 送原装充电头+120W快充线', price: 3900, area: '桂林' }), true);
    assert.equal(f.localFilter(task, { title: '小米14 送+10000毫安充电宝', price: 3500, area: '桂林' }), true);

    // 真加价帖精准拦截
    assert.equal(f.localFilter(task, { title: '小米15 12+256G 首发抢到 +500出', price: 3600, area: '桂林' }), false);
    assert.equal(f.localFilter({ keyword: '苹果', maxPrice: 500, cpvFilters: { '1': ['2'] } }, { title: 'iPhone duo折叠屏首发 黑色256GB +500', price: 500 }), false);

    // 价格哨兵与占位价精准拦截
    assert.equal(f.localFilter({ keyword: '苹果', cpvFilters: { '1': ['2'] } }, { title: '苹果回收', price: 99999999 }), false);
    assert.equal(f.localFilter({ keyword: '苹果', maxPrice: 500, cpvFilters: { '1': ['2'] } }, { title: '苹果官方订单 代购定金', price: 1 }), false);
  });

  it('屏蔽词命中统计按 itemId 去重且支持快照/还原（diag 不留痕）', () => {
    const f = makeFilter();
    const task = { keyword: '显卡', excludeWords: ['矿卡'], sellerBlockWords: ['工作室'], cpvFilters: { '1': ['2'] } };
    const snap = f.snapshotWordHits();
    assert.equal(f.localFilter(task, { itemId: 'i1', title: 'RTX3070 矿卡出', price: 1000 }), false);
    assert.equal(f.localFilter(task, { itemId: 'i1', title: 'RTX3070 矿卡出', price: 1000 }), false);
    assert.equal(f.getWordHits()['标题|矿卡'].count, 1);

    assert.equal(f.localFilter(task, { itemId: 'i2', title: 'RTX3070 自用', seller: 'XX数码工作室', price: 1000 }), false);
    assert.equal(f.getWordHits()['卖家|工作室'].count, 1);

    f.restoreWordHits(snap);
    assert.deepEqual(f.getWordHits(), {});
  });
});

describe('src/filter.cjs · 商贩三路信号识别', () => {
  it('能综合频次、昵称与卖家主页件数/简介识别商贩并排序', () => {
    const now = Date.now();
    assert.equal(sellerNameLooksShop('吉光数码小李'), true);
    assert.equal(sellerNameLooksShop('爱吃草莓的橘子'), false);
    assert.equal(sellerIntroLooksShop('桂林有实体店支持验机批发'), true);

    const hits = [
      // 卖家 A：频次 5 + 昵称像商家 + 主页 120 件（3 路全中，应排第一）
      ...Array.from({ length: 5 }, (_, i) => ({ itemId: 'a' + i, sellerId: 'sA', seller: '桂林数码店', publishTime: now - 1000 })),
      // 卖家 B：只有 1 条但主页 80 件在售（靠主页信号命中）
      { itemId: 'b1', sellerId: 'sB', seller: '普通昵称', publishTime: now - 1000 },
      // 卖家 C：个人卖家 1 条且主页 3 件（不应被识别）
      { itemId: 'c1', sellerId: 'sC', seller: '自用闲置', publishTime: now - 1000 }
    ];
    const f = makeFilter({
      hits,
      sellerProfiles: {
        sA: { items: 120, intro: '实体店批发' },
        sB: { items: 80, intro: '' },
        sC: { items: 3, intro: '个人闲置' }
      }
    });
    const suspects = f.computeSellerSuspects();
    assert.equal(suspects.length, 2);
    assert.equal(suspects[0].sellerId, 'sA');
    assert.match(suspects[0].why, /频次 5 条/);
    assert.match(suspects[0].why, /昵称像商家/);
    assert.match(suspects[0].why, /主页 120 件在售/);
    assert.equal(suspects[1].sellerId, 'sB');
    assert.match(suspects[1].why, /主页 80 件在售/);
  });
});
