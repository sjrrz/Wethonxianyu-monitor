'use strict';
/* ============================================================================
 * src/filter.cjs —— 地区反查、本地商品过滤、词命中统计与商贩三路信号计算
 * ----------------------------------------------------------------------------
 * 从 monitor.cjs 纯搬家拆出（逻辑与原版 100% 一致），纯计算不触网、不碰浏览器。
 * ========================================================================== */

const AREA_ALIAS = {
  '香港岛': '香港', '九龙': '香港', '九龙区': '香港', '新界': '香港', '新界区': '香港',
  '港岛': '香港', '澳门半岛': '澳门', '氹仔': '澳门', '路环': '澳门'
};

const LABEL_BRANDS = {
  apple: ['Apple/苹果', 'Apple', '苹果'],
  huawei: ['华为'], honor: ['荣耀'], xiaomi: ['小米', '红米', 'Redmi'],
  oppo: ['OPPO'], vivo: ['vivo', 'iQOO'], samsung: ['三星'], oneplus: ['一加'],
  realme: ['真我'], meizu: ['魅族'], nubia: ['努比亚', '红魔'], sony: ['索尼'],
  nokia: ['诺基亚'], zte: ['中兴'], google: ['Google', '谷歌']
};

const DEVICE_KEYS = [
  'iphone',
  '苹果x', '苹果xs', '苹果xr', '苹果se', '苹果6', '苹果7', '苹果8', '苹果9',
  '苹果11', '苹果12', '苹果13', '苹果14', '苹果15', '苹果16', '苹果17', '苹果18',
  'xsmax', 'xs max', 'iphonex', 'se一代', 'se二代', 'se1 ', 'se2 ', 'se3 ',
  'ipad', '平板', 'macbook', 'imac', '苹果电脑', 'watch', '手表', '手环', 'airpods'
];

const ACCESSORY_RE = /保护壳|手机壳|保护套|保护膜|贴膜|钢化膜|数据线|充电线|充电头|充电器|耳机套|耳塞|表带|表壳|支架|卡托|转接头|扩展坞|内存卡|硬盘盒|拆机|配件|后盖|外壳|排线|总成|镜片|手写笔|键盘|鼠标|收纳包|防尘塞/;

function buildRegionIndex(regions) {
  const provSet = new Set();
  const cityMap = {};   /* 市名 -> [省, …] */
  const areaMap = {};   /* 区县名 -> [{prov,city}, …] */
  try {
    (Array.isArray(regions) ? regions : []).forEach(function (g) {
      (g && g.list || []).forEach(function (p) {
        const pn = String((p && p.p) || '').replace(/\s+/g, '');
        if (!pn) return;
        provSet.add(pn);
        (p.c || []).forEach(function (x) {
          const cn = String((x && x.n) || '').replace(/\s+/g, '');
          if (cn) {
            if (!cityMap[cn]) cityMap[cn] = [];
            if (cityMap[cn].indexOf(pn) < 0) cityMap[cn].push(pn);
          }
          (x && x.a || []).forEach(function (a) {
            const an = String(a || '').replace(/\s+/g, '');
            if (!an) return;
            if (!areaMap[an]) areaMap[an] = [];
            const hit = areaMap[an].some(function (e) { return e.prov === pn && e.city === cn; });
            if (!hit) areaMap[an].push({ prov: pn, city: cn });
          });
        });
      });
    });
  } catch (e) {}
  return {
    provSet: provSet,
    cityMap: cityMap,
    areaMap: areaMap,
    ok: !!(provSet.size && Object.keys(areaMap).length)
  };
}

function storageWritten(titleLower) {
  return /(^|[^0-9])(\d{2,4})\s*(gb?|tb?)([^0-9]|$)/i.test(String(titleLower || ''));
}

function matchStorage(titleLower, n) {
  if (n >= 1024) return /(^|[^0-9])(1\s*tb?|1024\s*gb?)([^0-9]|$)/i.test(titleLower);
  const re = new RegExp('(^|[^0-9])' + n + '\\s*gb?([^0-9]|$)', 'i');
  return re.test(titleLower);
}

function tagBrand(tags, key) {
  const want = LABEL_BRANDS[key] || [];
  return (tags || []).some(function (t) { return want.some(function (w) { return String(t).indexOf(w) >= 0; }); });
}

function tagStorage(tags) {
  const out = [];
  (tags || []).forEach(function (t) {
    const m = /^\s*(\d+)\s*(GB|TB|G|T)\s*$/i.exec(String(t));
    if (!m) return;
    let n = Number(m[1]);
    if (/^T/i.test(m[2])) n = n * 1024;
    if (n === 1024 || n === 512 || n === 256 || n === 128 || n === 64 || n === 32 || n === 16) out.push(n);
  });
  return out;
}

function deviceTitle(titleLower) {
  const t = String(titleLower || '');
  let posHs = -1;
  for (const k of DEVICE_KEYS) {
    const p = t.indexOf(k);
    if (p >= 0 && (posHs < 0 || p < posHs)) posHs = p;
  }
  const gen = /(?:^|[^0-9a-z])(?:1[1-9]|x|xr|xs)(?:\s*(?:pro|max|plus|mini))\b/.exec(t);
  if (gen) {
    const lead = /^[^0-9a-z]/.test(gen[0]) ? 1 : 0;
    const p = gen.index + lead;
    if (posHs < 0 || p < posHs) posHs = p;
  }
  if (posHs < 0 && /(?:^|[^a-z])ip(?:hone|ad)?(?:[0-9]|$)/.test(t)) posHs = t.search(/(?:^|[^a-z])ip(?:hone|ad)?(?:[0-9]|$)/);
  if (posHs < 0 && /苹果/.test(t) && /(^|[^0-9])(16|32|64|128|256|512|1024)\s*(gb?|tb?)([^0-9]|$)/i.test(t)) posHs = 0;
  const acc = ACCESSORY_RE.exec(t);
  if (acc) {
    const p = acc.index;
    if (p <= 6) return false;
    if (posHs >= 0 && p >= posHs && p <= posHs + 10) return false;
  }
  return posHs >= 0;
}

function titleBlockWordsOf(task) {
  return (task.excludeWords || []).filter(Boolean);
}
function blockWordsOf(task) {
  return (task.descExcludeWords || []).filter(Boolean);
}
function sellerBlockWordsOf(task) {
  return (task.sellerBlockWords || []).filter(Boolean);
}

function sellerIntroLooksShop(s) {
  const t = String(s || '');
  if (t.length < 4) return false;
  return /实体店|批发|库存|现货|回收|置换|新机|二手|数码|专业|厂家|代理|拿货|同行|档口|出货|质保|包换|售后|走量|支持验机|批量/.test(t);
}

function sellerNameLooksShop(name) {
  const s = String(name || '');
  if (!s) return false;
  return /数码|通讯|手机|回收|置换|优品|严选|科技|商行|旗舰|专卖|批发|维修|电子|商城|店|配件|靓机|二手|当铺|典当|通讯行/.test(s);
}

function createFilter(deps) {
  const d = deps || {};
  const REGION_IDX = buildRegionIndex(d.regions || []);
  const CATALOG = d.catalog || { brands: [], versions: [] };
  const getCfg = typeof d.getCfg === 'function' ? d.getCfg : () => (d.cfg || {});
  const getSellerBlocked = typeof d.getSellerBlocked === 'function' ? d.getSellerBlocked : () => null;
  const getHits = typeof d.getHits === 'function' ? d.getHits : () => [];
  const getSellerBlocklist = typeof d.getSellerBlocklist === 'function' ? d.getSellerBlocklist : () => ({});
  const getSellerProfiles = typeof d.getSellerProfiles === 'function' ? d.getSellerProfiles : () => ({});
  const publishMsOf = typeof d.publishMsOf === 'function' ? d.publishMsOf : (h) => Number((h && h.publishTime) || 0);
  const log = typeof d.log === 'function' ? d.log : () => {};

  let wordHits = (d.initialWordHits && typeof d.initialWordHits === 'object') ? d.initialWordHits : {};
  let dropStats = {};
  let sellerBlockLogSilent = false;
  let sellerBlockSilentCount = 0;

  function resetDropStats() { dropStats = {}; }
  function noteDrop(reason, detail) {
    const k = String(reason || '其他');
    dropStats[k] = (dropStats[k] || 0) + 1;
    if (detail && !dropStats['_ex_' + k]) dropStats['_ex_' + k] = String(detail).slice(0, 40);
  }
  function dropStatsLine() {
    const ks = Object.keys(dropStats).filter(function (k) { return k.indexOf('_ex_') !== 0 && k.indexOf('_pass_') !== 0; });
    if (!ks.length) return '';
    ks.sort(function (a, b) { return dropStats[b] - dropStats[a]; });
    return ks.map(function (k) { return k + ' ' + dropStats[k]; }).join(' · ');
  }
  function notePass(reason) {
    const k = '_pass_' + String(reason || '其他');
    dropStats[k] = (dropStats[k] || 0) + 1;
  }
  function dropPassLine() {
    const ks = Object.keys(dropStats).filter(function (k) { return k.indexOf('_pass_') === 0; });
    if (!ks.length) return '';
    ks.sort(function (a, b) { return dropStats[b] - dropStats[a]; });
    return ks.map(function (k) { return k.slice(6) + ' ' + dropStats[k]; }).join(' · ');
  }

  function noteWordHit(kind, word, itemId) {
    const k = kind + '|' + String(word);
    let e = wordHits[k];
    if (!e || typeof e !== 'object') e = wordHits[k] = { count: 0, lastAt: 0, recent: [] };
    if (!Array.isArray(e.recent)) e.recent = [];
    if (itemId) {
      if (e.recent.indexOf(String(itemId)) >= 0) return;
      e.recent.push(String(itemId));
      if (e.recent.length > 300) e.recent.splice(0, e.recent.length - 300);
    }
    e.count = (Number(e.count) || 0) + 1;
    e.lastAt = Date.now();
  }
  function pruneWordHits() {
    const keep = {};
    const cut = Date.now() - 60 * 86400000;
    Object.keys(wordHits).forEach(function (k) {
      const e = wordHits[k];
      if (!e || typeof e !== 'object') return;
      if ((Number(e.lastAt) || 0) < cut) return;
      keep[k] = { count: Number(e.count) || 0, lastAt: Number(e.lastAt) || 0, recent: Array.isArray(e.recent) ? e.recent : [] };
    });
    wordHits = keep;
  }
  function getWordHits() { return wordHits; }
  function snapshotWordHits() { return JSON.stringify(wordHits); }
  function restoreWordHits(snap) {
    try {
      const parsed = JSON.parse(snap);
      for (const k in wordHits) delete wordHits[k];
      Object.assign(wordHits, parsed);
    } catch (e) {}
  }

  function setSellerBlockSilent(on) {
    sellerBlockLogSilent = !!on;
    sellerBlockSilentCount = 0;
  }
  function getSellerBlockSilentCount() { return sellerBlockSilentCount; }

  function regionOk(task, it) {
    const P = String((task && task.province) || '').replace(/\s+/g, '');
    const C = String((task && task.city) || '').replace(/\s+/g, '');
    const A = String((task && task.area) || '').replace(/\s+/g, '');
    let a = String((it && it.area) || '').replace(/\s+/g, '');
    if (!P && !C) return true;
    if (!a) { notePass('地区未知'); return true; }
    a = AREA_ALIAS[a] || a;
    if ((A && a === A) || (C && a === C)) return true;
    if (!REGION_IDX.ok) return P ? true : false;
    const cps = REGION_IDX.cityMap[a];
    if (cps && cps.length) {
      if (P && cps.indexOf(P) < 0) return false;
      if (C) return false;
      return true;
    }
    if (P && a === P) return true;
    const acs = REGION_IDX.areaMap[a];
    if (acs && acs.length) {
      if (A) return false;
      for (let i = 0; i < acs.length; i++) {
        const e = acs[i];
        if (P && e.prov !== P) continue;
        if (!C || e.city === C) return true;
      }
      return false;
    }
    if (REGION_IDX.provSet.has(a)) return false;
    notePass('地区未识别');
    return true;
  }

  function brandFromKeyword(kw) {
    const s = String(kw || '').toLowerCase().replace(/\s+/g, '');
    if (!s) return [];
    for (const b of (CATALOG.brands || [])) {
      for (const k of (b.k || [])) {
        const kk = String(k).toLowerCase();
        if (kk && s.indexOf(kk) >= 0) return [b.v];
      }
    }
    return [];
  }

  function hasAnyKeyword(titleLower, list) {
    return (list || []).some(function (k) {
      const def = (CATALOG.brands || []).concat(CATALOG.versions || []).find(function (x) { return x.v === k; });
      if (def && def.k) return def.k.some(function (kk) { return titleLower.indexOf(String(kk).toLowerCase()) >= 0; });
      return false;
    });
  }

  function localFilter(task, it) {
    const cfg = getCfg() || {};
    if (it.price != null && Number(it.price) >= 1000000) { noteDrop('价格哨兵', '¥' + it.price); return false; }
    if (task.minPrice != null && !(it.price >= task.minPrice)) { noteDrop('低于最低价', '¥' + it.price + ' < ' + task.minPrice); return false; }
    if (task.maxPrice != null && !(it.price <= task.maxPrice)) { noteDrop('高于最高价', '¥' + it.price + ' > ' + task.maxPrice); return false; }
    const title = it.title || '';
    const tl = title.toLowerCase();
    const hasCpv = !!(task.cpvFilters && typeof task.cpvFilters === 'object' && Object.keys(task.cpvFilters).length);

    for (const w of (task.mustContain || [])) if (w && tl.indexOf(String(w).toLowerCase()) < 0) { noteDrop('缺少必须词', '需「' + w + '」'); return false; }
    if (!regionOk(task, it)) { noteDrop('非目标地区', '「' + String((it && it.area) || '未知') + '」'); return false; }

    {
      const phMax = Number(cfg.placeholderPriceMax == null ? 10 : cfg.placeholderPriceMax);
      if (phMax > 0 && it.price != null && Number(it.price) <= phMax) {
        const phRe = /(定金|订金|预售|代购|尾款|拍下|改价|咨询|联系|私聊|补差价|一元拍|预约|排队|官方订单|官网订单|京东首发|天猫首发|抢购|代抢|改单|锁单)/;
        const phMarkup = /(?:[+＋]\s*\d{2,5})|(?:加价|加钱|另加|补差|再加)/;
        if (phRe.test(tl) || phMarkup.test(tl)) { noteDrop('占位价/预售', '≤' + phMax + '元 ' + title.slice(0, 20)); return false; }
      }
    }
    {
      const mx = (task.maxPrice != null ? Number(task.maxPrice) : null);
      if (mx != null && it.price != null) {
        const sTitle = String(title);
        const reMk = /[+＋]\s*(\d{2,5})/g;
        const STORAGE_SIZES = { 32: 1, 64: 1, 128: 1, 256: 1, 512: 1, 1024: 1, 2048: 1 };
        let mk;
        while ((mk = reMk.exec(sTitle)) !== null) {
          const add = Number(mk[1]);
          if (!(add > 0)) continue;
          const after = sTitle.slice(mk.index + mk[0].length);
          if (/^\s*(?:gb?|tb?|mb?|mah|w|hz|fps|cm|mm|kg|%|毫安|瓦|赫兹|新|折|天|个月|月|年|英寸|寸|万|像素|帧|克)\b/i.test(after)) continue;
          if (/^\s*(?:毫安|瓦|赫兹|新|折|天|个月|月|年|英寸|寸|万|像素|帧|克)/.test(after)) continue;
          const before = sTitle.slice(0, mk.index);
          if (STORAGE_SIZES[add] && /(?:^|[^\d])(?:2|3|4|6|8|12|16|18|24|32|64)\s*(?:gb?)?\s*$/i.test(before)) continue;
          const real = Number(it.price) + add;
          if (real > mx) { noteDrop('加价后超预算', '¥' + it.price + '+' + add + '=' + real + ' > ' + mx); return false; }
        }
      }
    }

    const brandNeed = hasCpv ? [] : ((task.brands || []).length ? task.brands : brandFromKeyword(task.keyword));
    if (brandNeed.length) {
      const tags = it.tags || [];
      const hit = brandNeed.some(function (k) { return tagBrand(tags, k); });
      if (!hit && !hasAnyKeyword(tl, brandNeed)) { noteDrop('非目标品牌', '需 ' + brandNeed.join('/')); return false; }
    }
    if (!hasCpv && (task.versions || []).length && !hasAnyKeyword(tl, task.versions)) { noteDrop('非目标型号', '需 ' + task.versions.join('/')); return false; }
    if (!hasCpv) {
      const tags = it.tags || [];
      const st = tagStorage(tags);
      const want = (task.storages || []).map(Number);
      const generic = !brandFromKeyword(task.keyword).length;
      if (generic) {
        if (want.length) {
          if (st.length) {
            if (!want.some(function (n) { return st.indexOf(Number(n)) >= 0; })) {
              noteDrop('容量不符(标签)', '标签 ' + st.join('/') + 'GB · ' + title.slice(0, 20)); return false;
            }
          } else if (storageWritten(tl) && !want.some(function (n) { return matchStorage(tl, Number(n)); })) {
            noteDrop('容量不符(标题)', '需 ' + task.storages.join('/') + 'GB · ' + title.slice(0, 20)); return false;
          }
        }
      } else if (!want.length) {
        if (!deviceTitle(tl)) { noteDrop('非目标品类', title.slice(0, 20)); return false; }
      } else if (st.length) {
        if (!want.some(function (n) { return st.indexOf(Number(n)) >= 0; })) {
          noteDrop('容量不符(标签)', '标签 ' + st.join('/') + 'GB · ' + title.slice(0, 20)); return false;
        }
      } else if (storageWritten(tl)) {
        if (!want.some(function (n) { return matchStorage(tl, Number(n)); })) {
          noteDrop('容量不符(标题)', '需 ' + task.storages.join('/') + 'GB · ' + title.slice(0, 20)); return false;
        }
      } else if (cfg.storageStrict) {
        noteDrop('未写容量(严格模式)', title.slice(0, 20)); return false;
      } else if (deviceTitle(tl)) {
        notePass('标题未写容量');
      } else {
        noteDrop('非手机品类(未写容量)', title.slice(0, 20)); return false;
      }
    }

    for (const w of titleBlockWordsOf(task)) {
      if (w && tl.indexOf(String(w).toLowerCase()) >= 0) { noteDrop('标题屏蔽词', '「' + w + '」'); noteWordHit('标题', w, it.itemId); return false; }
    }
    for (const w of sellerBlockWordsOf(task)) {
      const sn = String((it && it.seller) || '').toLowerCase();
      if (w && sn.indexOf(String(w).toLowerCase()) >= 0) { noteDrop('卖家屏蔽词', '「' + w + '」'); noteWordHit('卖家', w, it.itemId); return false; }
    }

    {
      const bl = getSellerBlocked(it);
      if (bl) {
        if (sellerBlockLogSilent) {
          sellerBlockSilentCount++;
        } else {
          log('   [自动屏蔽卖家] ' + ((it.title || '').slice(0, 24)) + ' ← 卖家 ' + (bl.name || it.seller || ''));
        }
        noteDrop('自动屏蔽卖家', (bl.name || it.seller || ''));
        return false;
      }
    }

    const need = task.credit || '';
    if (need) {
      const RANK = { '一般': 1, '良好': 2, '优秀': 3, '极好': 4 };
      const got = RANK[it.credit] || 0;
      if (got < (RANK[need] || 0)) { noteDrop('信用不足', '需' + need + ' 实为' + (it.credit || '未知')); return false; }
    }
    const days = Number(task.publishDays || 0);
    if (days > 0 && it.publishTimeAdjusted) {
      const age = (Date.now() - it.publishTimeAdjusted) / 86400000;
      if (age > days) { noteDrop('超出发布天数', Math.round(age) + '天 > ' + days + '天'); return false; }
    }
    return true;
  }

  function computeSellerSuspects() {
    const cfg = getCfg() || {};
    if (!cfg.autoBlockSellers) return [];
    const hits = getHits() || [];
    const sellerBlocklist = getSellerBlocklist() || {};
    const sellerProfiles = getSellerProfiles() || {};
    const min = Math.max(2, Number(cfg.autoBlockMinCount || 5));
    const days = Math.max(1, Number(cfg.autoBlockWindowDays || 7));
    const useName = cfg.autoBlockByName !== false;
    const useDeals = !!cfg.autoBlockByDeals;
    const minDeals = Math.max(1, Number(cfg.autoBlockMinDeals || 100));
    const useShop = cfg.autoBlockByShop !== false;
    const minItems = Math.max(1, Number(cfg.autoBlockMinItems || 40));
    const cut = Date.now() - days * 86400000;
    const m = {};
    const eat = function (h) {
      if (!h) return;
      const ts = publishMsOf(h);
      if (!ts || ts < cut) return;
      const key = h.sellerId || ('nick:' + (h.seller || ''));
      if (key === 'nick:' || key === 'nick:undefined') return;
      if (!m[key]) m[key] = { name: h.seller || '', count: 0, rate: h.sellerRate || '', deals: h.sellerDeals || 0, newest: ts };
      m[key].count++;
      if (ts > m[key].newest) m[key].newest = ts;
      if (h.sellerRate) m[key].rate = h.sellerRate;
      if (h.sellerDeals) m[key].deals = h.sellerDeals;
    };
    for (const h of hits) eat(h);
    for (const k in sellerBlocklist) {
      const e = sellerBlocklist[k];
      if (!e) continue;
      if (Array.isArray(e.hidden)) for (const h of e.hidden) eat(h);
    }
    const out = [];
    for (const k in m) {
      const e = m[k];
      const why = [];
      if (e.count >= min) why.push('频次 ' + e.count + ' 条');
      if (useName && e.count >= 2 && sellerNameLooksShop(e.name)) why.push('昵称像商家');
      if (useDeals && e.count >= 1 && (e.deals || 0) >= minDeals) why.push('评价 ' + e.deals);
      let prof = null;
      if (useShop) {
        prof = sellerProfiles[k] || null;
        if (prof) {
          const it = Number(prof.items || 0);
          if (it >= minItems) why.push('主页 ' + it + ' 件在售');
          else if (sellerIntroLooksShop(prof.intro)) why.push('简介像商家');
        }
      }
      if (!why.length) continue;
      out.push({
        sellerId: k,
        name: e.name || ('卖家 ' + k.slice(0, 6)),
        count: e.count,
        rate: e.rate || '',
        deals: e.deals || 0,
        newest: e.newest,
        blocked: !!sellerBlocklist[k],
        why: why.join(' · '),
        shopItems: prof ? Number(prof.items || 0) : null,
        shopIntro: prof ? String(prof.intro || '') : '',
        shopLvl: prof ? String(prof.lvl || '') : '',
        shopBq: prof ? String(prof.bq || '') : ''
      });
    }
    out.sort(function (a, b) {
      const wa = (a.why || '').split(' · ').length, wb = (b.why || '').split(' · ').length;
      if (wb !== wa) return wb - wa;
      return b.count - a.count;
    });
    return out;
  }

  return {
    REGION_IDX,
    regionOk,
    brandFromKeyword,
    hasAnyKeyword,
    storageWritten,
    matchStorage,
    tagBrand,
    tagStorage,
    deviceTitle,
    localFilter,
    titleBlockWordsOf,
    blockWordsOf,
    sellerBlockWordsOf,
    sellerIntroLooksShop,
    sellerNameLooksShop,
    computeSellerSuspects,
    resetDropStats,
    noteDrop,
    dropStatsLine,
    notePass,
    dropPassLine,
    noteWordHit,
    pruneWordHits,
    getWordHits,
    snapshotWordHits,
    restoreWordHits,
    setSellerBlockSilent,
    getSellerBlockSilentCount
  };
}

module.exports = {
  createFilter,
  buildRegionIndex,
  AREA_ALIAS,
  LABEL_BRANDS,
  DEVICE_KEYS,
  ACCESSORY_RE,
  storageWritten,
  matchStorage,
  tagBrand,
  tagStorage,
  deviceTitle,
  titleBlockWordsOf,
  blockWordsOf,
  sellerBlockWordsOf,
  sellerIntroLooksShop,
  sellerNameLooksShop
};
