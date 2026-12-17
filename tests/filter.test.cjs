'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createFilter,
  storageWritten,
  matchStorage,
  cpvStoragesOf,
  tagStorage,
  deviceTitle,
  sellerNameLooksShop,
  sellerIntroLooksShop,
  bqLabel,
  titleHardShopMatch,
  strongShopNameMatch,
  buildMatrixIndex,
  matrixTemplateMatch,
  matrixSoftHits,
  hardShopReasonOf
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
    getFilterTreeCache: () => (opts.filterTreeCache || {}),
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

  it('cpvFilters 勾选存储容量时，localFilter 执行本地二次容量校验拦掉 64G/128G，且不误杀非存储类目', () => {
    const task = {
      keyword: 'xsmax',
      minPrice: 200,
      maxPrice: 500,
      cpvFilters: { '12304035': ['11835346', '25484125'] } // 256GB, 512GB
    };
    assert.deepEqual(cpvStoragesOf(task, {}), [256, 512]);
    // 选了「其他」时不限制
    assert.deepEqual(cpvStoragesOf({ keyword: 'xsmax', cpvFilters: { '12304035': ['11835346', '20213'] } }, {}), []);
    // 非存储属性（如品牌/成色）不触发容量过滤
    assert.deepEqual(cpvStoragesOf({ keyword: '显卡', cpvFilters: { '20000': ['30111'] } }, {}), []);
    // 通过 filterTreeCache 的 pname 自动识别非 12304035 的存储容量组（含 2TB）
    assert.deepEqual(
      cpvStoragesOf(
        { keyword: '电脑', cpvFilters: { '99999': ['v1', 'v2'] } },
        { 电脑: [{ pid: '99999', pname: '硬盘容量', values: [{ vid: 'v1', label: '1TB' }, { vid: 'v2', label: '2TB' }] }] }
      ),
      [1024, 2048]
    );

    const fLoose = makeFilter({ cfg: { placeholderPriceMax: 10, storageStrict: false } });
    assert.equal(fLoose.localFilter(task, { title: 'Apple iPhone Xs Max 64G 国行版', price: 460 }), false);
    assert.equal(fLoose.localFilter(task, { title: '苹果xsmax 128G金色 国行', price: 420 }), false);
    assert.equal(fLoose.localFilter(task, { title: '苹果xsmax 64内存 国行', price: 350 }), false);
    assert.equal(fLoose.localFilter(task, { title: '苹果xsmax 成色好', tags: ['64GB'], price: 400 }), false);
    assert.equal(fLoose.localFilter(task, { title: 'Apple iPhone Xs Max 256G 国行版', price: 480 }), true);
    assert.equal(fLoose.localFilter(task, { title: '苹果xsmax 512G 黑色', price: 500 }), true);
    assert.equal(fLoose.localFilter(task, { title: '苹果xsmax 256内存 原装', price: 450 }), true);
    assert.equal(fLoose.localFilter(task, { title: '苹果xsmax 个人自用未写容量', price: 450 }), true);

    const fStrict = makeFilter({ cfg: { placeholderPriceMax: 10, storageStrict: true } });
    assert.equal(fStrict.localFilter(task, { title: '苹果xsmax 个人自用未写容量', price: 450 }), false);
    assert.equal(fStrict.localFilter(task, { title: '苹果xsmax 256G 个人自用', price: 450 }), true);

    // 2TB 匹配正常
    assert.equal(matchStorage('macbook pro 2tb 国行', 2048), true);
    assert.equal(matchStorage('macbook pro 1tb 国行', 2048), false);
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

  it('铁证级识别（Tier 1）精准命中 4 类商贩铁证，不误杀正常个人卖家', () => {
    // 1) 平台认证商户
    assert.equal(bqLabel('selfEmployed'), '个体工商户');
    assert.equal(bqLabel('licensedOperation'), '企业持证商户');
    assert.equal(hardShopReasonOf({ sellerId: 's1', seller: '屋檐下的小欣子', title: '个人闲置xsmax 256g' }, { bq: 'selfEmployed' }, null), '个体工商户');

    // 2) 商贩硬行话（命中 4 个样本中的不撕标/发货前实拍视频/7天退换等，且不误伤个人卖家）
    assert.equal(titleHardShopMatch('支持邮寄包邮，不撕标。质量问题7天内可协商退换'), '防拆/不撕标');
    assert.equal(titleHardShopMatch('发货前提供实拍视频，默发圆通，顺丰补差'), '发货前实拍视频');
    assert.equal(titleHardShopMatch('纯原无修，店保365天本地面交'), '店铺质保');
    assert.equal(titleHardShopMatch('iPhoneXsMax 256G 便宜包邮出 可以插卡 需要多大小宝可以联系 走平台下单'), '多配置/问要多大');
    assert.equal(titleHardShopMatch('iPhone XS Max 256G，电池健康度90左右，适合当备用机、学生机、主力机都很合适'), 'AI堆货模板(模糊电池+三机排比)');
    assert.equal(titleHardShopMatch('苹果xsmax 256G，电池健康77%，适合主力机、备用机、拍照机'), '');
    assert.equal(titleHardShopMatch('个人自用无拆修，官网在保，发货前视频确认，售出不退不换'), '');
    assert.equal(titleHardShopMatch('自用苹果14 Pro 256G，原装无修，支持同城自提'), '');

    // 3) 强商家昵称（排除「数码宝贝」「科技感」等普通网名）
    assert.equal(strongShopNameMatch('馨馨iPhone小店'), true);
    assert.equal(strongShopNameMatch('华强数码工作机'), true);
    assert.equal(strongShopNameMatch('数码宝贝'), false);
    assert.equal(strongShopNameMatch('科技感小猫'), false);
    assert.equal(strongShopNameMatch('爱吃草莓的橘子'), false);

    // 4) 跨号复制矩阵文案（>=3 不同账号共用非官方套话长文命中；闲鱼官方默认尾注与 AI 帮写套话不误判）
    const tpl = 'iPhone Xs Max 256G 银色 之前买来专门拍照的，原相机有实况，自带磨皮感，日常拍人拍景都挺出片。自己一直备用的机子，现在闲置出。';
    const aiBoiler = '苹果13 Pro 256G 国行双卡，功能全正常，插卡即用，账号已退，支持同城自提，外地顺丰到付，喜欢直接拍，感兴趣的话点“我想要”和我私聊吧～';
    const corpus = [
      { sellerId: 'm1', title: tpl },
      { sellerId: 'm2', title: tpl },
      { sellerId: 'm3', title: tpl },
      { sellerId: 'p1', title: aiBoiler },
      { sellerId: 'p2', title: aiBoiler },
      { sellerId: 'p3', title: aiBoiler },
      { sellerId: 'p4', title: aiBoiler }
    ];
    const idx = buildMatrixIndex(corpus);
    assert.equal(matrixTemplateMatch({ sellerId: 'm1', title: tpl }, idx, 3), 3);
    assert.equal(matrixTemplateMatch({ sellerId: 'p1', title: aiBoiler }, idx, 3), 0);
  });

  it('软信号组合（Tier 2）只进疑似商贩候选栏，不触发铁证级自动屏蔽', () => {
    const now = Date.now();
    const softTitle = '出个人自用xsmax，拍照自带磨皮很出片！喜欢的宝子私信我鸭～ #拍照神器 #复古滤镜 #苹果手机';
    assert.ok(matrixSoftHits(softTitle).length >= 2);
    assert.equal(hardShopReasonOf({ sellerId: 'sSoft', seller: '芝士饱饱', title: softTitle }, null, null), '');

    const f = makeFilter({
      hits: [{ itemId: 'soft1', sellerId: 'sSoft', seller: '芝士饱饱', title: softTitle, publishTime: now - 1000 }]
    });
    const suspects = f.computeSellerSuspects();
    assert.equal(suspects.length, 1);
    assert.equal(suspects[0].sellerId, 'sSoft');
    assert.match(suspects[0].why, /疑似矩阵话术/);
  });
});
