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
  const s = String(titleLower || '');
  return /(^|[^0-9])(\d{2,4})\s*(gb?|tb?)([^0-9]|$)/i.test(s)
    || /(^|[^0-9])(16|32|64|128|256|512|1024)\s*内存/.test(s);
}

function matchStorage(titleLower, n) {
  const s = String(titleLower || '');
  if (n >= 1024) {
    const tb = n / 1024;
    if (new RegExp('(^|[^0-9])(' + tb + '\\s*tb?|' + n + '\\s*gb?)([^0-9]|$)', 'i').test(s)) return true;
  } else {
    const re = new RegExp('(^|[^0-9])' + n + '\\s*gb?([^0-9]|$)', 'i');
    if (re.test(s)) return true;
  }
  return new RegExp('(^|[^0-9])' + n + '\\s*内存', 'i').test(s);
}

/* 闲鱼官方「存储容量」属性（pid=12304035）常用 vid → 容量(GB) 兜底映射 */
const CPV_STORAGE_VIDS = {
  '21402': 4, '41420': 8, '103646': 16, '4209035': 32,
  '6630567': 64, '11835331': 128, '11835346': 256,
  '25484125': 512, '3228744': 640, '118104': 1024, '118101': 2048
};

function parseStorageLabel(label) {
  const m = /^\s*(\d+)\s*(GB|TB|G|T)\s*$/i.exec(String(label || ''));
  if (!m) return null;
  let n = Number(m[1]);
  if (/^T/i.test(m[2])) n = n * 1024;
  return (isFinite(n) && n > 0) ? n : null;
}

/* 从任务的 cpvFilters 里解析用户选中的目标存储容量（GB 数组）；没选或选了「其他」返回 [] */
function cpvStoragesOf(task, filterTreeCache) {
  const cf = task && task.cpvFilters;
  if (!cf || typeof cf !== 'object' || Array.isArray(cf)) return [];
  const pids = Object.keys(cf);
  if (!pids.length) return [];
  const trees = (filterTreeCache && typeof filterTreeCache === 'object') ? filterTreeCache : {};
  const kwKey = String((task && task.keyword) || '').trim().toLowerCase();
  const findGroup = function (pid) {
    if (kwKey && Array.isArray(trees[kwKey])) {
      const g = trees[kwKey].find(function (x) { return x && String(x.pid) === String(pid); });
      if (g) return g;
    }
    for (const k in trees) {
      const arr = trees[k];
      if (!Array.isArray(arr)) continue;
      const g = arr.find(function (x) { return x && String(x.pid) === String(pid); });
      if (g) return g;
    }
    return null;
  };
  const out = [];
  for (const pid of pids) {
    const vids = (Array.isArray(cf[pid]) ? cf[pid] : []).map(String).filter(Boolean);
    if (!vids.length) continue;
    const grp = findGroup(pid);
    const isStoragePid = (String(pid) === '12304035') || !!(grp && /存储容量|机身内存|硬盘容量|储存容量/.test(String(grp.pname || '')));
    if (!isStoragePid) continue;
    for (const vid of vids) {
      let label = '';
      if (grp && Array.isArray(grp.values)) {
        const hit = grp.values.find(function (v) { return v && String(v.vid) === vid; });
        if (hit && hit.label) label = String(hit.label);
      }
      if (vid === '20213' || /其他/.test(label)) return [];
      const n = label ? parseStorageLabel(label) : (CPV_STORAGE_VIDS[vid] || null);
      if (n && out.indexOf(n) < 0) out.push(n);
    }
  }
  return out;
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

/* ============================================================================
 * 铁证级商贩识别（Tier 1 自动屏蔽）与疑似矩阵话术（Tier 2 人工候选）
 * ----------------------------------------------------------------------------
 * 100% 本地纯计算，零额外网络请求（不增加任何风控风险）。
 *   Tier 1 四条铁证（命中任一即可在扫货时直接自动屏蔽，并记录原因、随时可撤销）：
 *     ① 平台认证商户（seller-profile 里的 businessQuality.type：企业持证 / 个体工商户）
 *     ② 商贩硬行话（不撕标 / 7天退换 / 店铺质保 / 发货前实拍视频 / 顺丰补差 / 批发回收 / 实体店话术）
 *     ③ 跨号复制矩阵文案（去掉闲鱼官方默认尾注、AI 帮写套话与机型参数后，≥3 个不同 sellerId 共用同一段 ≥22 字文案）
 *     ④ 强商家昵称（排除「数码宝贝」「科技感」等常见普通网名后的高置信度商家词）
 *   Tier 2 软信号组合（≥2 项同时出现 → 不自动屏蔽，只送进顶部「疑似商贩」候选栏供人工确认）。
 * ========================================================================== */
function bqLabel(bq) {
  const s = String(bq || '').trim();
  if (!s) return '';
  if (s === 'licensedOperation') return '企业持证商户';
  if (s === 'selfEmployed') return '个体工商户';
  return '平台认证商户';
}

const HARD_TITLE_RULES = [
  { name: '防拆/不撕标', re: /不撕标|撕标不退|拆标不退|防拆标/ },
  { name: '7天退换售后', re: /(?:7|七)\s*天(?:内)?(?:可|支持)?(?:协商)?(?:无理由)?退换|质量问题.{0,6}(?:可|支持)?(?:协商)?退换/ },
  { name: '店铺质保', re: /(?:店铺|本店|商家|售后|免费|提供|支持)质保|(?:^|[^官苹原厂在])质保\s*(?:\d+\s*(?:天|个月|月|年)|(?:七|十五|三十|半|一|三|六)(?:天|个月|月|年))|店保(?:修)?\s*(?:\d+|一|两|三|六|半)/ },
  { name: '发货前实拍视频', re: /发货前(?:可)?(?:提供|发|拍|录|录制)(?:实拍|验机|细节)视频|下单(?:后)?(?:可)?(?:提供|发|拍)实拍视频/ },
  { name: '顺丰补差', re: /顺丰(?:需)?补差|补差(?:价)?发顺丰/ },
  { name: '批发/回收/代理', re: /两台起|多台起|批发价|同行拿货|一手货源|招代理|支持批发|大量现货|量大从优|批量出货|回收置换|高价回收|全国回收/ },
  { name: '多配置/问要多大', re: /需要\s*多大|要多大(?:内存|容量)?|多大(?:内存|容量)(?:都有|可选)|配置(?:齐全|都有|可选)|颜色(?:齐全|都有|随机|可选)|内存(?:齐全|都有|可选)|多台(?:现货|可选)/ },
  { name: '实体店话术', re: /实体店(?:直营|发货|出货|现货|保修|质保|保障|经营|销售)|本(?:店|铺)(?:所有|全部|承诺|专注|主营)/ }
];

const VAGUE_BATTERY_RE = /电池健康(?:度)?\s*(?:\d{2}\s*左右|正常|良好|很好|不错|高|耐用|85\+|90\+)/;
const THREE_ROLES_RE = /适合(?:当|做)?(?:主力机|备用机|学生机|拍照机|工作机|游戏机)[、，,/／\s]+(?:主力机|备用机|学生机|拍照机|工作机|游戏机)[、，,/／\s]+(?:主力机|备用机|学生机|拍照机|工作机|游戏机)/;

function titleHardShopMatch(title) {
  const t = String(title || '');
  if (!t) return '';
  for (let i = 0; i < HARD_TITLE_RULES.length; i++) {
    if (HARD_TITLE_RULES[i].re.test(t)) return HARD_TITLE_RULES[i].name;
  }
  if (VAGUE_BATTERY_RE.test(t) && THREE_ROLES_RE.test(t)) return 'AI堆货模板(模糊电池+三机排比)';
  return '';
}

const STRONG_SHOP_NAME_RE = /(?:小店|专营店?|专卖店?|旗舰店?|数码(?!宝贝)|通讯行?|回收|批发|商行|二手机|二手手机|二手数码|靓机|当铺|典当|手机店|手机铺|手机行|手机工作室|手机维修|科技(?!感)|严选|优品|优选|寄卖|机铺|数码馆|数码城|数码港|数码汇|货源|档口)/i;

function strongShopNameMatch(name) {
  const s = String(name || '').trim();
  if (!s) return false;
  return STRONG_SHOP_NAME_RE.test(s);
}

/* 跨号复制矩阵文案：先剔除闲鱼官方默认尾注、AI 帮写常见收尾句和机型/容量/颜色参数，避免把正常个人卖家当矩阵 */
const MATRIX_BOILERPLATE_RE = /感兴趣的话点.?我想要.?和我私聊吧[~～!！。.]*|喜欢就点.?我想要.?和我私聊吧[~～!！。.]*|想要的话点.?我想要.?和我私聊[~～!！。.]*|支持同城自提|同城可自提|外地(?:可发)?顺丰到付|顺丰到付|支持邮寄|支持包邮|价格可聊|价格好聊|喜欢直接拍|喜欢私聊|细节图?私聊发?|单机出无配件|仅单机|插卡即用|账号已退|id已退|支持恢复出厂设置|功能全?正常|屏幕显示正常|触控灵敏|触摸灵敏|系统流畅不卡|拍照清晰|面容解锁灵敏|主板原装无拆修|正常使用痕迹|诚心要的来|大刀勿扰|记者勿扰|到手刀勿扰|非诚勿扰|不支持七天无理由|售出不退不换|二手物品售出不退不换/gi;
const MATRIX_SPEC_RE = /#[^\s#]{1,20}|iphone|苹果|pro\s*max|xs\s*max|plus|mini|air|ipad|pro|max|xs|xr|se|国行|美版|港版|日版|韩版|欧版|双卡|单卡|全网通|无锁|有锁|原装|未拆封|官方|正品|\d+\s*(?:gb?|tb?|g|t)|1[1-9]|黑色|白色|金色|银色|蓝色|紫色|绿色|红色|粉色|灰色|原色|沙漠金|远峰蓝|暗夜紫|午夜色|星光色|钛金属/gi;

function cleanMatrixBody(title) {
  let s = String(title || '');
  s = s.replace(MATRIX_BOILERPLATE_RE, ' ');
  s = s.replace(MATRIX_SPEC_RE, ' ');
  s = s.replace(/[^\u4e00-\u9fa5a-zA-Z]/g, '').toLowerCase();
  return s;
}

function matrixShinglesOf(title) {
  const clean = cleanMatrixBody(title);
  const out = [];
  if (clean.length < 22) return out;
  for (let i = 0; i <= clean.length - 22; i += 6) {
    out.push(clean.slice(i, i + 22));
  }
  const tail = clean.slice(-22);
  if (out[out.length - 1] !== tail) out.push(tail);
  return out;
}

function buildMatrixIndex(items) {
  const shMap = new Map();
  for (const h of (items || [])) {
    if (!h) continue;
    const sid = String(h.sellerId || '').trim();
    if (!sid) continue;
    const shs = matrixShinglesOf(h.title);
    for (let i = 0; i < shs.length; i++) {
      let set = shMap.get(shs[i]);
      if (!set) { set = new Set(); shMap.set(shs[i], set); }
      set.add(sid);
    }
  }
  return shMap;
}

function matrixTemplateMatch(item, matrixIndex, minSellers) {
  if (!item || !matrixIndex || !matrixIndex.size) return 0;
  const sid = String(item.sellerId || '').trim();
  if (!sid) return 0;
  const need = Math.max(2, Number(minSellers || 3));
  const shs = matrixShinglesOf(item.title);
  let best = 0;
  for (let i = 0; i < shs.length; i++) {
    const set = matrixIndex.get(shs[i]);
    if (set && set.size >= need && set.size > best) best = set.size;
  }
  return best;
}

/* Tier 2 软信号组合（假装女生/个人卖家的常见矩阵话术，命中 ≥2 条仅进人工候选栏，不自动屏蔽） */
function matrixSoftHits(title) {
  const t = String(title || '');
  if (!t) return [];
  const hits = [];
  if (/出片|自带磨皮|奶油感|氛围感|复古感|自带美颜|磨皮感/.test(t)) hits.push('出片磨皮话术');
  if (/宝子|宝宝们|私信我鸭|滴滴我看|问价不买也没关系|欢迎来撩/.test(t)) hits.push('引流口癖');
  if (/(?:本来|当初|之前)买来(?:专门)?拍照|只出给个人|贩子勿扰|商贩勿扰/.test(t)) hits.push('伪个人话术');
  const tags = t.match(/#[^\s#]{2,18}/g) || [];
  if (tags.length >= 3) hits.push('多话题引流');
  if (/包邮/.test(t) && /(?:退换|验机|补差|运费险)/.test(t)) hits.push('包邮退换验机');
  return hits;
}

function hardShopReasonOf(item, prof, matrixIndex) {
  if (!item) return '';
  if (prof && prof.bq) return bqLabel(prof.bq);
  const hm = titleHardShopMatch(item.title);
  if (hm) return '商贩硬行话(' + hm + ')';
  const peers = matrixTemplateMatch(item, matrixIndex, 3);
  if (peers >= 3) return '矩阵复制文案(' + peers + '号同词)';
  if (strongShopNameMatch(item.seller)) return '强商家昵称';
  return '';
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
  const getFilterTreeCache = typeof d.getFilterTreeCache === 'function' ? d.getFilterTreeCache : () => ({});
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
    const cpvWantStorages = hasCpv ? cpvStoragesOf(task, getFilterTreeCache()) : [];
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
    } else if (cpvWantStorages.length) {
      /* 勾了官方「存储容量」筛选项（cpvFilters）时，闲鱼服务端经常漏过 64G/128G，
         这里按选中的目标容量做本地二次兜底，只作用于选了存储容量的任务，不误杀其他品类。 */
      const tags = it.tags || [];
      const st = tagStorage(tags);
      if (st.length) {
        if (!cpvWantStorages.some(function (n) { return st.indexOf(Number(n)) >= 0; })) {
          noteDrop('容量不符(标签)', '标签 ' + st.join('/') + 'GB · ' + title.slice(0, 20)); return false;
        }
      } else if (storageWritten(tl)) {
        if (!cpvWantStorages.some(function (n) { return matchStorage(tl, Number(n)); })) {
          noteDrop('容量不符(标题)', '需 ' + cpvWantStorages.join('/') + 'GB · ' + title.slice(0, 20)); return false;
        }
      } else if (cfg.storageStrict) {
        noteDrop('未写容量(严格模式)', title.slice(0, 20)); return false;
      } else {
        notePass('标题未写容量');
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
      if (!m[key]) m[key] = { name: h.seller || '', count: 0, rate: h.sellerRate || '', deals: h.sellerDeals || 0, newest: ts, softHits: [] };
      m[key].count++;
      if (ts > m[key].newest) m[key].newest = ts;
      if (h.sellerRate) m[key].rate = h.sellerRate;
      if (h.sellerDeals) m[key].deals = h.sellerDeals;
      const sh = matrixSoftHits(h.title);
      if (sh.length > m[key].softHits.length) m[key].softHits = sh;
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
          if (prof.bq) why.push(bqLabel(prof.bq));
          const it = Number(prof.items || 0);
          if (it >= minItems) why.push('主页 ' + it + ' 件在售');
          else if (sellerIntroLooksShop(prof.intro)) why.push('简介像商家');
        }
      }
      if (e.softHits && e.softHits.length >= 2) {
        why.push('疑似矩阵话术(' + e.softHits.slice(0, 2).join('+') + ')');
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
    parseStorageLabel,
    cpvStoragesOf,
    tagBrand,
    tagStorage,
    deviceTitle,
    localFilter,
    titleBlockWordsOf,
    blockWordsOf,
    sellerBlockWordsOf,
    sellerIntroLooksShop,
    sellerNameLooksShop,
    bqLabel,
    titleHardShopMatch,
    strongShopNameMatch,
    cleanMatrixBody,
    matrixShinglesOf,
    buildMatrixIndex,
    matrixTemplateMatch,
    matrixSoftHits,
    hardShopReasonOf,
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
  CPV_STORAGE_VIDS,
  parseStorageLabel,
  cpvStoragesOf,
  tagBrand,
  tagStorage,
  deviceTitle,
  titleBlockWordsOf,
  blockWordsOf,
  sellerBlockWordsOf,
  sellerIntroLooksShop,
  sellerNameLooksShop,
  bqLabel,
  HARD_TITLE_RULES,
  titleHardShopMatch,
  STRONG_SHOP_NAME_RE,
  strongShopNameMatch,
  cleanMatrixBody,
  matrixShinglesOf,
  buildMatrixIndex,
  matrixTemplateMatch,
  matrixSoftHits,
  hardShopReasonOf
};
