/* 闲鱼扫货监控 · 面板通用工具（从 panel/inject.js 纯搬家拆出，零业务逻辑变更） */
(function (root) {
  var ns = root.__SCAN_PANEL = root.__SCAN_PANEL || {};

  var twLabelOf = function (h) { return h === 0 ? '全部' : (h + '小时'); };

  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  /* 仅放行 http/https 外链，防止异常数据注入 javascript: 等危险协议 */
  var safeHttpUrl = function (u) {
    var s = String(u == null ? '' : u).trim();
    return /^https?:\/\//i.test(s) ? s : '#';
  };
  /* 折叠块（按钮点开才显示内容）：gid 唯一标识，title 是按钮文字，body 是展开内容 HTML。
     供 taskForm 与 renderFilter（全局卡片）共用，wireGroups 统一接线。 */
  var grpWrap = function (gid, title, body, open) {
    return '<div class="grp' + (open ? ' open' : '') + '" data-grp="' + gid + '">'
      + '<div class="grp-h" data-grp-tog><span class="grp-chev">▶</span><span class="grp-t">' + esc(title) + '</span></div>'
      + '<div class="grp-b">' + body + '</div></div>';
  };
  var fmt = function (iso) { try { return new Date(iso).toLocaleString('zh-CN'); } catch (e) { return iso || ''; } };
  var agoText = function (x) {
    /* 【修】旧版只看 x.ageMinutes —— 那是"采集那一刻"算出来的分钟数，
       采集后就不再更新，面板开着一小时还写"11分钟前发布"（实测过）。
       现在优先用发布时间现算；拿不到才退回 ageMinutes（老记录兜底）。 */
    var m = null;
    var ms = (typeof publishMsOf === 'function') ? publishMsOf(x) : 0;
    if (ms > 0) { m = Math.round((Date.now() - ms) / 60000); if (m < 0) m = 0; }
    else if (x.ageMinutes != null) m = x.ageMinutes;
    if (m == null) return '未知';
    if (m < 1) return '刚刚发布';
    if (m < 60) return m + '分钟前发布';
    if (m < 1440) return Math.floor(m / 60) + '小时前发布';
    return Math.floor(m / 1440) + '天前发布';
  };
  /* 闲鱼 publishAt 形如 "2026/10/16 12:15:20"，兼容 "2026-10-16 12:15:20" / ISO，解析失败返回 NaN
     【修】不能只用 Date.parse(s.replace(/\//g,'-').replace(' ','T'))：
       V8 对"月/日不补零"的 "2026-10-8T12:35:08" 返回 NaN。
       老数据里这种格式真实存在（toLocaleString('zh-CN') 不补零），
       一旦 NaN：24 小时过滤会把这批货整条丢掉、「新」标记不显示、时间显示"未知"。
       这里手工拆年月日时分秒重建 Date，任何补零/不补零的写法都能吃。 */
  var parsePublishAt = function (s) {
    if (s == null || s === '') return NaN;
    if (typeof s === 'number') return isFinite(s) ? s : NaN;
    var str = String(s).trim();
    /* 带 Z / ±HH:MM 时区偏移的必须走 Date.parse（手工构造只能按本地时区解释，会整体偏 8 小时） */
    if (/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(str)) {
      var tz = Date.parse(str);
      if (isFinite(tz)) return tz;
    }
    var m = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(str);
    if (m) {
      var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
        Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
      var t0 = d.getTime();
      if (isFinite(t0) && d.getDate() === Number(m[3])) return t0;
      /* 2/30、13/45 这类越界日期：不兜底，直接判无效 */
      if (Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31) return NaN;
    }
    var t = Date.parse(str);
    return t;
  };
  /* 一条命中的发布时间毫秒数（拿不到返回 0）：优先接口原始毫秒，再退回字符串 */
  var publishMsOf = function (x) {
    if (!x) return 0;
    var a = Number(x.publishTime || 0);
    if (isFinite(a) && a > 0) return a;
    var b = Number(x.publishTimeAdjusted || 0);
    if (isFinite(b) && b > 0) return b;
    var c = parsePublishAt(x.publishAt);
    return isFinite(c) && c > 0 ? c : 0;
  };
  /* 分钟数 → 人话（用于新鲜度体检） */
  var minsText = function (m) {
    if (m == null) return '未知';
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    if (m < 1440) return Math.floor(m / 60) + ' 小时前';
    return Math.floor(m / 1440) + ' 天前';
  };
  /* 秒数 → mm:ss（倒计时用） */
  var pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
  var cdText = function (sec) {
    if (sec == null || isNaN(sec)) return '待定';
    if (sec <= 0) return '正在刷新…';
    var m = Math.floor(sec / 60), s = sec % 60;
    return pad2(m) + ':' + pad2(s);
  };
  var clockText = function (d) {
    return d ? pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) : '--:--:--';
  };
  var hmsText = function (iso) {
    var t = Date.parse(iso);
    if (isNaN(t)) return { full: '—', hm: '—' };
    var d = new Date(t);
    return { full: pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()), hm: pad2(d.getHours()) + ':' + pad2(d.getMinutes()) };
  };

  /* 毫秒差 → "12秒 / 3分20秒 / 1小时2分" */
  function fmtDur(ms) {
    if (ms == null || isNaN(ms)) return '—';
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
    return Math.floor(s / 3600) + ' 小时 ' + Math.floor((s % 3600) / 60) + ' 分';
  }

  function spTime(ts) {
    var t = Number(ts);
    if (!isFinite(t) || t <= 0) return '';
    var d = new Date(t);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function toast(msg) {    var t = document.getElementById('__scan_toast');
    if (!t) return;
    t.textContent = msg; t.style.display = 'block';
    clearTimeout(t.__tm); t.__tm = setTimeout(function () { t.style.display = 'none'; }, 2200);
  }

  var readAtOf = function (x) {
    var t = Number(x.readAt);
    if (isFinite(t) && t > 0) return t;
    var f = Date.parse(x.foundAt);          /* 老记录没有 readAt，用采集时间兜底 */
    return isFinite(f) ? f : 0;
  };

  function createRegionHelpers(getCatalog) {
  /* ---- 地区工具（三级：省 → 市 → 区县） ---- */
  var findProv = function (name) {
    var groups = (getCatalog() && getCatalog().regionGroups) || [];
    for (var i = 0; i < groups.length; i++) {
      var lst = groups[i].list || [];
      for (var j = 0; j < lst.length; j++) if (lst[j].p === name) return lst[j];
    }
    return null;
  };
  var citiesOf = function (prov) {
    var p = findProv(prov);
    var out = [];
    ((p && p.c) || []).forEach(function (x) {
      if (typeof x === 'string') out.push({ n: x, a: [] });
      else out.push({ n: x.n, a: x.a || [] });
    });
    return out;
  };
  var areasOf = function (prov, city) {
    var cs = citiesOf(prov);
    for (var i = 0; i < cs.length; i++) if (cs[i].n === city) return cs[i].a || [];
    return [];
  };
  var cityOpts = function (prov, cur) {
    var cs = citiesOf(prov);
    var out = '<option value="">全省' + (prov ? '（' + esc(prov) + '）' : '') + '</option>';
    cs.forEach(function (c) {
      out += '<option value="' + esc(c.n) + '"' + (c.n === cur ? ' selected' : '') + '>' + esc(c.n) + '</option>';
    });
    return out;
  };
  var areaOpts = function (prov, city, cur) {
    var as = areasOf(prov, city);
    var head = city ? ('全' + esc(city)) : '全市';
    var out = '<option value="">' + head + '</option>';
    as.forEach(function (a) {
      out += '<option value="' + esc(a) + '"' + (a === cur ? ' selected' : '') + '>' + esc(a) + '</option>';
    });
    return out;
  };
    return {
      findProv: findProv,
      citiesOf: citiesOf,
      areasOf: areasOf,
      cityOpts: cityOpts,
      areaOpts: areaOpts
    };
  }

  ns.utils = {
    twLabelOf: twLabelOf,
    esc: esc,
    safeHttpUrl: safeHttpUrl,
    grpWrap: grpWrap,
    fmt: fmt,
    agoText: agoText,
    parsePublishAt: parsePublishAt,
    publishMsOf: publishMsOf,
    minsText: minsText,
    pad2: pad2,
    cdText: cdText,
    clockText: clockText,
    hmsText: hmsText,
    fmtDur: fmtDur,
    spTime: spTime,
    toast: toast,
    readAtOf: readAtOf,
    createRegionHelpers: createRegionHelpers
  };
})(typeof window !== 'undefined' ? window : globalThis);
