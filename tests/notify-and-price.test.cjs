'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const pm = require('../price-memory.cjs');
const notify = require('../notify.cjs');

describe('price-memory.cjs · 综合分与边界校验', () => {
  it('freshScore 在 freshMaxAgeHours 为 0 / null / 负数时回落 24 小时不抛错', () => {
    assert.equal(pm.freshScore({ ageMinutes: 120 }, 0), 1 - 120 / (24 * 60));
    assert.equal(pm.freshScore({ ageMinutes: 120 }, null), 1 - 120 / (24 * 60));
    assert.equal(pm.freshScore({ ageMinutes: 120 }, -10), 1 - 120 / (24 * 60));
    assert.equal(pm.freshScore({ ageMinutes: undefined }, 24), 0.5);
    assert.equal(pm.freshScore({}, 24), 0.5);
  });

  it('priceScore 与 rateScore 落在 [0, 1] 区间且越便宜分越高', () => {
    const task = { minPrice: 1000, maxPrice: 3000 };
    const cheap = pm.priceScore(1200, task);
    const dear = pm.priceScore(2800, task);
    assert.ok(cheap > dear);
    assert.equal(pm.priceScore(1500, {}), 0.5);
    assert.ok(pm.rateScore({ sellerRate: '98%', sellerDeals: 60 }) > pm.rateScore({ sellerRate: '80%', sellerDeals: 0 }));
  });

  it('satisfaction 综合分含降价加分且封顶 100', () => {
    const base = pm.satisfaction(
      { price: 1500, sellerRate: '95%', sellerDeals: 20, ageMinutes: 30 },
      { minPrice: 1000, maxPrice: 3000 },
      { freshMaxAgeHours: 24, dropPct: 0 }
    );
    const dropped = pm.satisfaction(
      { price: 1500, sellerRate: '95%', sellerDeals: 20, ageMinutes: 30 },
      { minPrice: 1000, maxPrice: 3000 },
      { freshMaxAgeHours: 24, dropPct: 0.25 }
    );
    assert.ok(dropped >= base);
    assert.ok(dropped <= 100);
  });
});

describe('notify.cjs · 配置归一化、分片、文案渲染与移动端链接', () => {
  it('normalizeConfig 总开关关闭时关闭所有外部渠道，并透传 __test', () => {
    const c = notify.normalizeConfig({
      enabled: false,
      __test: true,
      channels: { bark: { enabled: true, url: 'https://api.day.app/KEY123' } }
    });
    assert.equal(c.enabled, false);
    assert.equal(c.channels.bark.enabled, false);
    assert.equal(c.__test, true);
    const on = notify.buildEnabled(c);
    assert.deepEqual(on.map(t => t.def.key), ['log']);
  });

  it('splitByBytes 按字节上限切分且不拆坏中文 UTF-8 字符', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `第${i + 1}条商品：苹果手机成色很好`).join('\n');
    const chunks = notify.splitByBytes(lines, 120);
    assert.ok(chunks.length > 1);
    for (const ch of chunks) {
      assert.ok(notify.byteLen(ch) <= 120);
    }
    assert.equal(chunks.join('\n'), lines);
  });

  it('mobileUrl 将 PC 域与旧淘宝域归一为 h5.m.goofish.com 且幂等', () => {
    const m1 = notify.mobileUrl('https://www.goofish.com/item?id=123456');
    assert.equal(m1, 'https://h5.m.goofish.com/item?id=123456');
    assert.equal(notify.mobileUrl(m1), m1);
    assert.equal(
      notify.mobileUrl('https://2.taobao.com/item.htm?spm=a1&id=789012&foo=1'),
      'https://h5.m.goofish.com/item?id=789012'
    );
  });

  it('clipTitle 优先按标点截断，clipDesc 清除换行和噪声词', () => {
    const t = notify.clipTitle('苹果15 Pro Max 国行原装无拆修，电池健康96%，带原装盒子和快充线送手机壳', 24);
    assert.ok(t.endsWith('…'));
    assert.ok(t.length <= 25);
    assert.equal(notify.clipDesc('自用九九新\r\n想要\n无拆无修'), '自用九九新 / 无拆无修');
  });

  it('buildMessage 完整渲染与 compact 汇总渲染结构正确', () => {
    const item = {
      itemId: '999',
      priceText: '¥2500',
      title: 'iPhone 15 256G 国行自用',
      area: '广西 桂林',
      publishAt: '2026/12/02 10:00:00',
      seller: '测试卖家',
      sellerRate: '99%',
      url: 'https://www.goofish.com/item?id=999',
      __extra: { desc: '电池95无磕碰', satisfaction: 88, best: true }
    };
    const full = notify.buildMessage([item], { head: '命中 1 条', jump: item.url });
    assert.match(full.content, /简介：电池95无磕碰/);
    assert.match(full.content, /h5\.m\.goofish\.com\/item\?id=999/);
    assert.doesNotMatch(full.content, /本批最优/); // 只有 1 条时不输出噪音标签
    assert.equal(full.jump, 'https://h5.m.goofish.com/item?id=999');

    const compact = notify.buildMessage([item], { head: '汇总', compact: true });
    assert.doesNotMatch(compact.content, /简介：/);
    assert.match(compact.content, /广西 桂林 · 2026\/12\/02 10:00:00/);
  });
});
