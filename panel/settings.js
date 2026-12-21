/* 闲鱼扫货监控 · 搜索设置、任务表单与屏蔽词编辑器模块（从 panel/inject.js 纯搬家拆出） */
(function (root) {
  var ns = root.__SCAN_PANEL = root.__SCAN_PANEL || {};

  ns.createSettings = function createSettings(deps) {
    var state = deps.state;
    var esc = deps.esc;
    var grpWrap = deps.grpWrap;
    var toast = deps.toast;
    var citiesOf = deps.citiesOf;
    var areasOf = deps.areasOf;
    var cityOpts = deps.cityOpts;
    var areaOpts = deps.areaOpts;
    var notifyCard = deps.notifyCard;
    var readNotifyForm = deps.readNotifyForm;
    var bindNotifyUI = deps.bindNotifyUI;
    var switchTab = deps.switchTab;
    var loadHits = deps.loadHits;

  /* 【cpvFilters 动态筛选 2026-11-04】官方筛选项缓存：{关键词小写: [{pid,pname,values:[{vid,label}]}]} */
  var cpvTree = {};
  /* 【筛选项缓存 2026-11-04】服务端 filterTreeCache 的快照。
     面板刷新后 cpvTree 会清空，以前就靠它渲染 —— 结果界面显示「还没取到」，
     而配置里其实还存着 cpvFilters，一点保存就被清空。现在启动时先问服务端要快照。 */
  var cpvCacheLoaded = false;
  function loadCpvCache(cb) {
    if (cpvCacheLoaded) { cb && cb(); return; }
    fetch('/__scan/filtercache?t=' + Date.now())
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var trees = (d && d.trees) || {};
        Object.keys(trees).forEach(function (k) {
          if (!cpvTree[k] || !cpvTree[k].length) cpvTree[k] = trees[k];
        });
        cpvCacheLoaded = true;
        cb && cb();
      })
      .catch(function () { cpvCacheLoaded = true; cb && cb(); });
  }
  function fetchCpvTree(kw, cb, opt) {
    var key = String(kw || '').toLowerCase();
    if (!key) { cb && cb(); return; }
    if (cpvTree[key]) { cb && cb(); return; }
    fetch('/__scan/filtertree?keyword=' + encodeURIComponent(kw))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d && d.ok && Array.isArray(d.groups) && d.groups.length) {
          cpvTree[key] = d.groups;
        } else if (d && d.msg && !(opt && opt.silent)) {
          /* 【C 修复 2026-11-04】以前这里把后端的 msg 直接丢掉 ——
             待命时点「拉取筛选项」，后端明明回了「请先点开始监控」，
             界面却毫无反应，跟坏了一样。 */
          toast(d.msg);
        }
        cb && cb();
      })
      .catch(function (e) {
        if (!(opt && opt.silent)) toast('拉取筛选项失败：' + ((e && e.message) || '网络异常'));
        cb && cb();
      });
  }

  /* ---------- 筛选设置 ---------- */
  function openFilter() {
    var v = document.getElementById('__scan_view'); if (!v) return;
    if (!state.catalog) { v.innerHTML = '<div style="color:#8e8e93;padding:20px 0">加载筛选项...</div>'; return; }
    v.innerHTML = '<div style="color:#8e8e93;padding:20px 0">加载中...</div>';
    fetch('/__scan/config?t=' + Date.now()).then(function (r) { return r.json(); }).then(function (d) {
      state.conf = d;
      if (!state.conf.tasks || !state.conf.tasks.length) state.conf.tasks = [newTask()];
      /* 【A/B 修复 2026-11-04】先把服务端缓存的筛选项快照拉下来再渲染。
         以前只靠内存 cpvTree，刷新页面就空了 —— 界面显示「还没取到」，
         而配置里其实还存着 cpvFilters，于是一点保存就被清空。 */
      loadCpvCache(function () {
        /* 屏蔽词命中统计（哪个词真在起作用），取不到就按 0 显示，不影响使用 */
        fetch('/__scan/wordstats?t=' + Date.now()).then(function (r) { return r.json(); })
          .then(function (w) { wordStats = (w && w.stats) || {}; })
          .catch(function () { wordStats = {}; })
          .then(function () { renderFilter(); });
      });
    });
  }
  function newTask() {
    return { name: '新任务', keyword: '', minPrice: null, maxPrice: null, province: '', city: '', area: '', sort: 'default',
      priceSort: '', publishDays: 0, credit: '', quickFilters: [], brands: [], versions: [], storages: [], cpvFilters: {},
      mustContain: [], excludeWords: [], descExcludeWords: [], sellerBlockWords: [], rowsPerPage: 30, enabled: true };
  }
  /* ---------- 屏蔽词编辑器（标签化 + 命中统计 + 导入导出） ---------- */
  var wordStats = {};
  function bwEditor(fld, label, words, kindTip) {
    return '<div><span class="lb">' + label + '</span>'
      + '<div class="bwbox" data-bw="' + fld + '">'
      + '<input type="hidden" data-f="' + fld + '" value="' + esc((words || []).join(',')) + '">'
      + '<div class="bwlist"></div>'
      + '<input class="bwin" placeholder="输入一个词，回车就加；也可以直接粘贴多个（逗号/空格/换行分隔）">'
      + '<div class="bwbar">'
      + '<span data-bwcopy>复制词表</span><span data-bwimp>粘贴导入</span><span data-bwclear>清空</span>'
      + '<span class="dim">' + kindTip + '</span>'
      + '</div>'
      + '<div class="bwimp"><textarea placeholder="一行一个，或用逗号分隔，例如：&#10;壳&#10;膜&#10;支架"></textarea>'
      + '<div style="margin-top:6px;display:flex;gap:14px"><span data-bwok style="color:#007aff;font-weight:600">确定导入</span><span data-bwcancel style="color:#8e8e93">取消</span></div></div>'
      + '</div></div>';
  }
  function wireBwEditors(root) {
    root.querySelectorAll('[data-bw]').forEach(function (box) {
      var fld = box.getAttribute('data-bw');
      var kind = fld === 'excludeWords' ? '标题' : (fld === 'sellerBlockWords' ? '卖家' : '内容');
      var hid = box.querySelector('[data-f="' + fld + '"]');
      var list = box.querySelector('.bwlist');
      var inp = box.querySelector('.bwin');
      var imp = box.querySelector('.bwimp');
      var ta = imp.querySelector('textarea');
      var read = function () { return (hid.value || '').split(/[,，、\s]+/).filter(Boolean); };
      var render = function () {
        var ws = read();
        list.innerHTML = ws.map(function (w) {
          var st = (wordStats || {})[kind + '|' + w];
          var n = st ? (Number(st.count) || 0) : 0;
          return '<span class="bwt' + (n ? '' : ' zero') + '" data-w="' + esc(w) + '">' + esc(w)
            + '<span class="h"' + (n ? '' : ' style="background:#f2f2f7;color:#8e8e93"') + '>'
            + (n ? '命中 ' + n : '未命中') + '</span>'
            + '<span class="x" title="删掉这个词">×</span></span>';
        }).join('') || '<span style="font-size:11px;color:#c7c7cc">还没有词，在下面输入框里加</span>';
        list.querySelectorAll('.bwt .x').forEach(function (x) {
          x.onclick = function () {
            var w = x.parentNode.getAttribute('data-w');
            write(read().filter(function (a) { return a !== w; }));
          };
        });
      };
      var write = function (arr) {
        var seen2 = {}, out = [];
        arr.forEach(function (w) { w = String(w).trim(); if (!w || seen2[w]) return; seen2[w] = 1; out.push(w); });
        hid.value = out.join(',');
        render();
      };
      var commit = function () {
        var raw = inp.value; if (!raw || !raw.trim()) return;
        write(read().concat(raw.split(/[,，、\s]+/)));
        inp.value = '';
      };
      inp.onkeydown = function (e) {
        if (e.key === 'Enter' || e.key === ',' || e.key === '，') { e.preventDefault(); commit(); }
      };
      inp.onblur = commit;
      inp.onpaste = function () { setTimeout(commit, 0); };
      box.querySelector('[data-bwclear]').onclick = function () { write([]); };
      box.querySelector('[data-bwcopy]').onclick = function () {
        var txt = read().join('\n');
        var t2 = document.createElement('textarea');
        t2.value = txt; t2.style.position = 'fixed'; t2.style.opacity = '0';
        document.body.appendChild(t2); t2.select();
        try { document.execCommand('copy'); toast('已复制 ' + read().length + ' 个词'); }
        catch (e) { toast('复制失败，请手动选中'); }
        document.body.removeChild(t2);
      };
      box.querySelector('[data-bwimp]').onclick = function () {
        imp.style.display = imp.style.display === 'block' ? 'none' : 'block';
        if (imp.style.display === 'block') ta.focus();
      };
      box.querySelector('[data-bwok]').onclick = function () {
        write(read().concat((ta.value || '').split(/[,，、\s]+/)));
        ta.value = ''; imp.style.display = 'none';
      };
      box.querySelector('[data-bwcancel]').onclick = function () { imp.style.display = 'none'; };
      render();
    });
  }

  function renderFilter() {
    var v = document.getElementById('__scan_view');
    document.getElementById('__scan_count').textContent = state.conf.tasks.length + ' 个任务';
    document.getElementById('__scan_sub').textContent = '改完记得点「保存并生效」，无需重启程序';
    var secH = function (num, title, sub) {
      return '<div style="display:flex;align-items:baseline;gap:10px;margin:20px 0 10px">'
        + '<span style="width:22px;height:22px;border-radius:50%;background:var(--blue);color:#fff;font-size:12px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;flex:none">' + num + '</span>'
        + '<span style="font-size:15px;font-weight:600;color:var(--ink);letter-spacing:-.1px">' + esc(title) + '</span>'
        + (sub ? '<span style="font-size:12px;color:var(--muted)">' + esc(sub) + '</span>' : '')
        + '</div>';
    };
    v.innerHTML = '<div class="secbar">'
      + '<button class="sectab on" data-sec="scan">① 扫什么</button>'
      + '<button class="sectab" data-sec="notify">② 消息推送</button>'
      + '<button class="sectab" data-sec="advanced">③ 高级设置</button>'
      + '</div>'
      + '<div class="secpane on" data-pane="scan"><div style="margin-bottom:4px;font-size:12px;color:var(--muted)">设置关键词、地区、价格和官方筛选项</div>'
      + state.conf.tasks.map(function (t, i) { return taskForm(t, i); }).join('')
      + '<div style="display:flex;gap:10px;margin:4px 0 0">'
      + '<button class="btn" id="__scan_add">+ 添加任务</button>'
      + '</div></div>'
      + '<div class="secpane" data-pane="notify">' + notifyCard() + '</div>'
      + '<div class="secpane" data-pane="advanced"><div style="padding:0 0 16px;border-bottom:1px solid var(--line);margin-bottom:16px"><div style="font-size:13px;font-weight:600;color:#1d1d1f;margin-bottom:10px">商贩自动识别</div><div class="row2">'
      + '<div><span class="lb">同一卖家最近几天内出现 ≥ N 条就提示屏蔽</span>'
      + '<input type="number" id="__scan_abmin" min="2" max="200" step="1" value="' + esc(String(state.conf.autoBlockMinCount || 5)) + '">'
      + '</div>'
      + '<div><span class="lb">统计时间窗口（天）</span>'
      + '<input type="number" id="__scan_abdays" min="1" max="30" step="1" value="' + esc(String(state.conf.autoBlockWindowDays || 7)) + '">'
      + '</div>'
      + '</div>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer">'
      + '<input type="checkbox" id="__scan_abon"' + (state.conf.autoBlockSellers === false ? '' : ' checked') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '启用商贩识别（总开关：关闭后既不自动屏蔽，也不展示疑似商贩候选）</label>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#1d1d1f;cursor:pointer;margin-top:8px">'
      + '<input type="checkbox" id="__scan_abhard"' + (state.conf.autoBlockHardShops === false ? '' : ' checked') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '<span><b>扫货时自动屏蔽铁证商贩</b>（持证/个体工商户、不撕标/7天退换/店保/发货前实拍视频等硬行话、≥3号复制矩阵、强商家昵称）<b style="color:#34c759">推荐开</b></span></label>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer;margin-top:8px">'
      + '<input type="checkbox" id="__scan_abname"' + (state.conf.autoBlockByName === false ? '' : ' checked') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '昵称识别（名字里带 数码/通讯/回收/优品/批发/店 等词，且 ≥2 条）<b style="color:#34c759">推荐开</b></label>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer;margin-top:6px">'
      + '<input type="checkbox" id="__scan_abdeals"' + (state.conf.autoBlockByDeals ? ' checked' : '') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '评价数识别（评价 ≥ <input type="number" id="__scan_abmdeal" min="1" max="99999" step="1" value="' + esc(String(state.conf.autoBlockMinDeals || 100)) + '" style="width:74px;display:inline-block;padding:3px 6px;font-size:12px"> 条）'
      + '<b style="color:#ff3b30">误伤多，默认关</b></label>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer;margin-top:6px">'
      + '<input type="checkbox" id="__scan_abshop"' + (state.conf.autoBlockByShop === false ? '' : ' checked') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '主页识别（卖家主页在售 ≥ <input type="number" id="__scan_abmitems" min="1" max="9999" step="1" value="' + esc(String(state.conf.autoBlockMinItems || 40)) + '" style="width:74px;display:inline-block;padding:3px 6px;font-size:12px"> 件，或简介里写着实体店/批发/回收等）'
      + '<b style="color:#34c759">推荐开</b></label>'
      + '<div class="row2" style="margin-top:8px">'
      + '<div><span class="lb">每轮最多查几个卖家主页（查得越多越准，但也越慢）</span>'
      + '<input type="number" id="__scan_abprobe" min="0" max="40" step="1" value="' + esc(String(state.conf.autoBlockMaxProbePerRound != null ? state.conf.autoBlockMaxProbePerRound : 15)) + '">'
      + '</div>'
      + '<div><span class="lb">已收录卖家主页</span>'
      + '<input type="text" value="' + esc(String(state.conf.shopProbed || 0)) + ' 个" readonly style="background:#f7f7fa;color:#8e8e93">'
      + '</div>'
      + '</div>'
      + '<div class="tip" style="margin-top:8px;font-size:11px;line-height:1.7;color:#8e8e93">'
      + '只用「频次」会漏掉库存品类宽、我们只搜到一两条的商贩，所以加了「昵称」这一路。<br>'
      + '实测用你已屏蔽的 14 个商贩当标准答案：频次(7天)+昵称 → 全部认出，候选举例 25 个；'
      + '加评价数会多冒出 43 个卖得多的个人号（如「卖原装机的小刘 评价3866」），所以默认关。<br>'
      + '「主页识别」是第三路：直接看这个号本身有多大（宝贝 147 件 vs 个人 3 件），'
      + '能抓到「我们只搜到 1 条但库存几百件」的大商贩（比如 木子数码 1 条 / 主页 238 件）。<br>'
      + '「铁证商贩自动屏蔽」纯本地内存判断，<b>零额外网络请求</b>（不增加风控）；自动拉黑的卖家都会写明原因并存进「查看/解除屏蔽名单」，'
      + '误伤了随时一键解除，解除后系统会记住放行，不再重复自动拉黑；至于「假装女生出片/磨皮/宝子」这类软特征，只送进顶部「疑似商贩」候选栏让你自己把关。<br>'
      + '已屏蔽卖家的历史商品会一起参与统计，所以屏蔽得越多不会让识别失灵。</div></div>'
      + '<div style="padding:0 0 16px;border-bottom:1px solid var(--line);margin-bottom:16px">'
      + '<div style="font-size:13px;font-weight:600;color:#1d1d1f;margin-bottom:10px">建基线时只收多久以内发布的货</div>'
      + '<div class="row2">'
      + '<div><span class="lb">建基线补货时，只把最近 N 小时内发布的收进列表</span>'
      + '<input type="number" id="__scan_seedage" min="0" max="720" step="1" value="' + esc(String(state.conf.seedMaxAgeHours != null ? state.conf.seedMaxAgeHours : 24)) + '">'
      + '</div>'
      + '<div><span class="lb">说明</span>'
      + '<input type="text" value="0 = 不过滤（旧行为）" readonly style="background:#f7f7fa;color:#8e8e93">'
      + '</div>'
      + '</div>'
      + '<div class="tip" style="margin-top:8px;font-size:11px;line-height:1.7;color:#8e8e93">'
      + '改筛选条件（关键词/价格/地区…）会自动清库并重建基线。建基线的做法是把搜索结果一直翻到第 50 页，'
      + '而第 2 页往后基本是「几天前发布、现在还在卖」的老货 —— 官网照列，但对你扫货没用。<br>'
      + '这里设一个时间闸门：只有最近 N 小时内发布的才进列表，更老的一律只登记不再重复报，不显示。<br>'
      + '填 <b>0</b> 回到旧行为（老货也全收进来）。默认 <b>24</b> 小时。</div>'
      + '</div>'
      + '<div style="padding:0 0 16px;border-bottom:1px solid var(--line);margin-bottom:16px">'
      + '<div style="font-size:13px;font-weight:600;color:#1d1d1f;margin-bottom:10px">命中精度（这几项改完只影响下一轮，不会清库）</div>'
      + '<div class="row2">'
      + '<div><span class="lb">每轮往后翻几页（1 页≈30 条，翻得越多越不容易漏）</span>'
      + '<input type="number" id="__scan_incpages" min="1" max="10" step="1" value="' + esc(String(state.conf.incrementalPages != null ? state.conf.incrementalPages : 3)) + '">'
      + '</div>'
      + '<div><span class="lb">新命中时效：只收最近 N 小时内发布的（0=不过滤）</span>'
      + '<input type="number" id="__scan_freshage" min="0" max="720" step="1" value="' + esc(String(state.conf.freshMaxAgeHours != null ? state.conf.freshMaxAgeHours : 24)) + '">'
      + '</div>'
      + '</div>'
      + '<div class="row2" style="margin-top:8px">'
      + '<div><span class="lb">占位价阈值（标价 ≤ N 元且带预售话术/加价后缀的丢掉）</span>'
      + '<input type="number" id="__scan_phpricemax" min="0" max="1000" step="1" value="' + esc(String(state.conf.placeholderPriceMax != null ? state.conf.placeholderPriceMax : 10)) + '">'
      + '</div>'
      + '<div><span class="lb">标题和标签都看不出容量时</span>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer;padding:6px 0">'
      + '<input type="checkbox" id="__scan_strictstorage"' + (state.conf.storageStrict ? ' checked' : '') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '严格丢弃（默认关：标题没写容量但看着像手机就放行）</label>'
      + '</div>'
      + '</div>'
      + '<div class="tip" style="margin-top:8px;font-size:11px;line-height:1.7;color:#8e8e93">'
      + '· <b>翻页数</b>：以前固定只翻 1 页，每轮只看 30 条，一个市的货源根本不够。默认 3 页 ≈ 88 条。<br>'
      + '· <b>时效</b>：闲鱼综合排序第 2 页往后常混进「挂了几天还在卖」的老货；只收最近 N 小时的，面板才不会全是前几天的。<br>'
      + '· <b>占位价</b>：¥1 的「iPhone Duo 官方订单 +1000可交」这类入口价帖，标价 1 元真实价 1001，以前直通价格闸门。<br>'
      + '· <b>容量</b>：默认「看不出容量但像手机就放行」，能收下懒得写 256G 的真机，也不会放进 AirPods/手表/MacBook；勾严格后一律不收。</div>'
      + '</div>'
      + '<div style="padding:0 0 16px;border-bottom:1px solid var(--line);margin-bottom:16px">'
      + '<div style="font-size:13px;font-weight:600;color:#1d1d1f;margin-bottom:10px">启动与节奏（改完下一轮生效）</div>'
      + '<div class="row2">'
      + '<div><span class="lb">启动方式</span>'
      + '<select id="__scan_startmode" style="width:100%">'
      + '<option value="hold"' + (String(state.conf.startMode || 'hold') !== 'auto' ? ' selected' : '') + '>先待命，点「开始监控」再扫（推荐）</option>'
      + '<option value="auto"' + (String(state.conf.startMode || 'hold') === 'auto' ? ' selected' : '') + '>启动就开始扫（老行为）</option>'
      + '</select>'
      + '</div>'
      + '<div><span class="lb">连点保护：距上一轮不足 N 秒就顺延（0=关闭）</span>'
      + '<input type="number" id="__scan_resumegap" min="0" max="3600" step="10" value="' + esc(String(state.conf.resumeMinGapSec != null ? state.conf.resumeMinGapSec : 180)) + '">'
      + '</div>'
      + '</div>'
      + '<div style="margin-top:10px;padding:10px 12px;background:#f7f7fa;border:1px solid var(--line);border-radius:10px">'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#1d1d1f;cursor:pointer;font-weight:600">'
      + '<input type="checkbox" id="__scan_nighton"' + (state.conf.nightSlowEnabled === false ? '' : ' checked') + ' style="width:15px;height:15px;accent-color:#007aff;cursor:pointer">'
      + '🌙 夜间自动降频（深夜几乎无人上新，自动放慢间隔防过夜弹滑块）<b style="color:#34c759">推荐开</b></label>'
      + '<div class="row" style="margin-top:8px">'
      + '<div><span class="lb">夜间开始（0-23 点）</span><input type="number" id="__scan_nightstart" min="0" max="23" step="1" value="' + esc(String(state.conf.nightStartHour != null ? state.conf.nightStartHour : 0)) + '"></div>'
      + '<div><span class="lb">夜间结束（0-23 点）</span><input type="number" id="__scan_nightend" min="0" max="23" step="1" value="' + esc(String(state.conf.nightEndHour != null ? state.conf.nightEndHour : 7)) + '"></div>'
      + '<div><span class="lb">夜间间隔（秒，默认 1080=18分）</span><input type="number" id="__scan_nightint" min="60" max="7200" step="60" value="' + esc(String(state.conf.nightIntervalSeconds != null ? state.conf.nightIntervalSeconds : 1080)) + '"></div>'
      + '</div></div>'
      + '<div class="tip" style="margin-top:8px;font-size:11px;line-height:1.7;color:#8e8e93">'
      + '· <b>待命</b>：双击程序后浏览器和登录态都就绪，但<b>一个搜索请求都不发</b>；'
      + '点面板右上角「▶ 开始监控」或托盘同款菜单项才开始。待命不过期。<br>'
      + '· 点「开始/暂停」本身不发任何请求，不会增加风控风险；<b>但每点一次「开始」就多跑一轮</b>，'
      + '一两分钟内连点会打出一长串页面请求。所以有连点保护：默认 180 秒，连点十次也只跑一轮。<br>'
      + '· 点「暂停」会立刻中断等待，但<b>不会打断正在跑的那一轮</b>（最长再等 60 秒）。</div>'
      + '</div>'
      + '<div style="padding:0 0 16px;border-bottom:1px solid var(--line);margin-bottom:16px">'
      + '<div style="font-size:13px;font-weight:600;color:#1d1d1f;margin-bottom:10px">重建基线的节奏（改完下一轮生效，不会清库）</div>'
      + '<div class="row2">'
      + '<div><span class="lb">是否往回翻历史（关掉只扫新上架）</span>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer;padding:6px 0">'
      + '<input type="checkbox" id="__scan_deepsweep"' + (state.conf.deepSweep !== false ? ' checked' : '') + ' style="width:15px;height:15px;accent-color:#007aff;cursor:pointer">'
      + '启用全量基线</label>'
      + '</div>'
      + '<div><span class="lb">基线总页数（50 页 ≈ 1500 条，上限 50）</span>'
      + '<input type="number" id="__scan_deepmaxpages" min="10" max="50" step="5" value="' + esc(String(state.conf.deepMaxPages != null ? state.conf.deepMaxPages : 50)) + '">'
      + '</div>'
      + '</div>'
      + '<div class="row2" style="margin-top:8px">'
      + '<div><span class="lb">基线每轮翻几页（<b style="color:#ff9500">超过 5 有被挤爆风险</b>）</span>'
      + '<input type="number" id="__scan_deepperround" min="1" max="10" step="1" value="' + esc(String(state.conf.deepPagesPerRound != null ? state.conf.deepPagesPerRound : 3)) + '">'
      + '</div>'
      + '<div><span class="lb">基线页间隔毫秒（2000~15000，越大越稳）</span>'
      + '<input type="number" id="__scan_deepgapms" min="1200" max="15000" step="500" value="' + esc(String(state.conf.deepPageGapMs != null ? state.conf.deepPageGapMs : 4000)) + '">'
      + '</div>'
      + '</div>'
      + '<div class="tip" style="margin-top:8px;font-size:11px;line-height:1.7;color:#8e8e93">'
      + '· 改关键词 / 改价格 / 改地区都会触发一次「全量基线」，默认 50 页分十几轮慢慢走完（约 1.5 小时），期间<b>不推送</b>，只静默收录。<br>'
      + '· <b>每轮翻几页</b>是唯一真会触发风控的参数：<b style="color:#ff5a4e">10 页已是实测被挤爆的值</b>，默认 3 页从来没出过事。想快点走完可以调到 5，别超过 5。<br>'
      + '· <b>页间隔</b>是每翻一页停多久，调小能变快但更容易被盯上。代码下限 1200 毫秒，填 0 也会按 1200 走。<br>'
      + '· 关闭「启用全量基线」后，改条件只从最新开始扫，<b>挂很久的老货永远进不来</b>，想捞压箱底的便宜货别关。</div>'
      + '</div>'
      + '<div style="padding:0 0 16px;border-bottom:1px solid var(--line);margin-bottom:16px">'
      + '<div style="font-size:13px;font-weight:600;color:#1d1d1f;margin-bottom:10px">其他</div>'
      + '<div class="row2">'
      + '<div><span class="lb">每轮最多抓几条简介（0=不抓；调大增加请求量）</span>'
      + '<input type="number" id="__scan_maxdescround" min="0" max="30" step="1" value="' + esc(String(state.conf.maxDescPerRound != null ? state.conf.maxDescPerRound : 15)) + '">'
      + '</div>'
      + '<div><span class="lb">启动监控时自动打开这个面板页</span>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer;padding:6px 0">'
      + '<input type="checkbox" id="__scan_autoopen"' + (state.conf.autoOpen !== false ? ' checked' : '') + ' style="width:15px;height:15px;accent-color:#007aff;cursor:pointer">'
      + '启动时自动打开</label>'
      + '</div>'
      + '</div>'
      + '<div style="margin-top:10px;padding:10px 12px;background:rgba(255,149,0,.07);border:1px solid rgba(255,149,0,.28);border-radius:10px">'
      + '<label style="display:flex;align-items:flex-start;gap:9px;font-size:12px;color:#1d1d1f;cursor:pointer;line-height:1.65">'
      + '<input type="checkbox" id="__scan_showexisting"' + (state.conf.showExistingOnFirstRun !== false ? ' checked' : '') + ' style="width:15px;height:15px;margin-top:2px;accent-color:#ff9500;cursor:pointer;flex:none">'
      + '<span><b style="color:#ff9500">首次 / 改条件时，把当前在售全部推一遍手机</b><br>'
      + '<span style="color:#6e6e73">这是唯一会造成「手机连响几十次」的开关。默认关闭 = 静默建立基线，只推之后真正新上架的。'
      + '勾上后保存会二次确认。</span></span></label>'
      + '</div>'
      + '<div class="tip" style="margin-top:8px;font-size:11px;line-height:1.7;color:#8e8e93">'
      + '· <b>抓简介</b>：推送正文里那行「简介：」是发送时现抓的，每条是一次额外请求。默认 15 条/轮，调大容易引起注意。<br>'
      + '· 简介有缓存（同一商品只抓一次），所以实际请求量比这个数字小得多。</div>'
      + '</div>'
      + '<div style="padding:0 0 4px">'
      + '<div style="font-size:13px;font-weight:600;color:#1d1d1f;margin-bottom:10px">重启后的积压推送（改完下一轮生效，不会清库）</div>'
      + '<div class="row2">'
      + '<div><span class="lb">只看最近 N 小时内发布的积压（0=不限）</span>'
      + '<input type="number" id="__scan_bootage" min="0" max="72" step="1" value="' + esc(String(state.conf.bootPushMaxAgeHours != null ? state.conf.bootPushMaxAgeHours : 2)) + '">'
      + '</div>'
      + '<div><span class="lb">启动后积压最多推几条（0=不限）</span>'
      + '<input type="number" id="__scan_bootcnt" min="0" max="50" step="1" value="' + esc(String(state.conf.bootPushMaxCount != null ? state.conf.bootPushMaxCount : 15)) + '">'
      + '</div>'
      + '</div>'
      + '<div class="tip" style="margin-top:8px;font-size:11px;line-height:1.7;color:#8e8e93">'
      + '关机/退出程序这段时间里上架的货，重新启动后会被一次翻出来。以前这些会全部推到手机，'
      + '关机久一点就一次响几十声。<br>'
      + '现在按<b>条数</b>封顶：只挑综合分最高的那几条推到手机，其余照常进面板（一条不少，只是不响）。'
      + '超过 3 条时并成<b>一条</b>通知，八条货只响一声。<br>'
      + '启动之后<b>真正新上架</b>的货不受这里限制，永远全推。默认：最近 <b>2</b> 小时、最多 <b>15</b> 条。</div>'
      + '</div></div>'
      + '<div class="savebar"><button class="btn g" id="__scan_save">保存并生效</button></div>'
      + '<div class="fr tip" style="margin-top:14px">说明（照闲鱼网页版搜索页顶栏重做）：<br>'
      + '· 「发布时间」= 官网那个「新发布」按钮里的档位：<b>最新 / 1天内 / 3天内 / 7天内 / 14天内</b><br>'
      + '&nbsp;&nbsp;「最新」= 不限时间、按上架时间最新排序（扫货一般用这个，或配 1天内）<br>'
      + '· 「排序」= 官网「综合」下拉里的子项：<b>综合 / 最近活跃 / 信用排序</b><br>'
      + '&nbsp;&nbsp;注意：发布时间选了某个天数后，官网会忽略排序、按综合返回（这里也一样）<br>'
      + '· 「价格排序」= 官网「价格」下拉：<b>不限 / 价格从低到高 / 价格从高到低</b>，优先于上面两个<br>'
      + '· 官网没有「新发布」这个排序选项——它就是上面那个时间按钮，之前这里写错了，已按官网改正<br>'
      + '· 多个标签可同时勾选（如 个人闲置 + 包邮）<br>'
      + '· 价格、区域、标签是服务端筛选；排除词、发布时间、卖家信用在本地二次过滤<br>'
      + '· 「卖家信用」按闲鱼称号过滤：信用极好 &gt; 优秀 &gt; 良好<br>'
      + '· 「屏蔽标题词」按标题匹配（本地即时过滤，不花请求）<br>'
      + '· 「屏蔽内容词」按商品完整页正文匹配（要读一次详情，只对新商品执行，读过会记住）<br>'
      + '· 「屏蔽卖家词」按卖家昵称匹配（本地即时过滤，不花请求）</div>';
    wireBwEditors(v);
    wireMsels(v);
    wireGroups(v);
    wireSections(v);

    function readForm() {
      var out = [];
      v.querySelectorAll('[data-task]').forEach(function (box) {
        var g = function (k) { var e = box.querySelector('[data-f="' + k + '"]'); return e ? e.value.trim() : ''; };
        var num = function (k) { var s = g(k); return s === '' ? null : Number(s); };
        var pick = function (fld) {
          var e = box.querySelector('.msel[data-msel="' + fld + '"] input[type=hidden]');
          return e ? (e.value || '').split(',').filter(Boolean) : [];
        };
        out.push({
          name: (function () {
            var raw = g('name');
            var kw = g('keyword');
            var prov = g('province'), city = g('city'), area = g('area');
            var auto = kw ? kw : ('任务' + (out.length + 1));
            if (prov) auto += ' · ' + prov + (city ? '·' + city : '') + (area ? '·' + area : '');
            /* 老任务保留原名：name 是内部钥匙（基线/水位线/命中记录都拿它当键），
               改了会把历史命中当孤儿清掉。只有新建任务（占位名「新任务」）才自动取名。 */
            return (raw && raw !== '新任务') ? raw : auto;
          })(),
          keyword: g('keyword'),
          minPrice: num('minPrice'), maxPrice: num('maxPrice'),
          province: g('province'), city: g('city'), area: g('area'),
          /* 三个控件各管一件事，和官网顶栏一一对应：
               发布时间 = 官网「新发布」下拉（最新/1天内/3天内/7天内/14天内）
               排序     = 官网「综合」下拉（综合/最近活跃/信用排序）
               价格排序 = 官网「价格」下拉（不限/从低到高/从高到低） */
          sort: g('sort') || 'default',
          publishDays: Number(g('timeSort') || 0),
          priceSort: g('priceSort') || '',
          credit: g('credit'),
          quickFilters: pick('quickFilters'),
          brands: pick('brands'),
          versions: pick('versions'),
          storages: pick('storages').map(Number),
          cpvFilters: (function () {
            var o = {};
            box.querySelectorAll('.msel[data-msel^="cpv:"] input[type=hidden]').forEach(function (e) {
              var pid = e.closest('.msel').getAttribute('data-msel').slice(4);
              var vids = (e.value || '').split(',').filter(Boolean);
              if (vids.length) o[pid] = vids;
            });
            /* 【A 修复 2026-11-04】界面上没画出筛选项时，绝不能当成「用户清空了」。
               判据：这个关键词在 cpvTree 里没有树（说明压根没渲染下拉），
               而配置里这份任务还存着 cpvFilters —— 那就原样保留。否则
               刷新一次页面再点保存，服务器上已选的筛选项就被静默抹掉了。 */
            var kwKey = String(g('keyword') || '').trim().toLowerCase();
            if (!Object.keys(o).length && !cpvTree[kwKey]) {
              var oldCpvVal = (state.conf && state.conf.tasks && state.conf.tasks[out.length] && state.conf.tasks[out.length].cpvFilters) || null;
              if (oldCpvVal && typeof oldCpvVal === 'object') {
                var keep = {};
                Object.keys(oldCpvVal).forEach(function (k) {
                  var v = oldCpvVal[k];
                  if (v && v.length) keep[k] = v.slice();
                });
                if (Object.keys(keep).length) return keep;
              }
            }
            return o;
          })(),
          mustContain: g('mustContain').split(/[,，\s]+/).filter(Boolean),
          excludeWords: g('excludeWords').split(/[,，\s]+/).filter(Boolean),
          descExcludeWords: g('descExcludeWords').split(/[,，\s]+/).filter(Boolean),
          sellerBlockWords: g('sellerBlockWords').split(/[,，\s]+/).filter(Boolean),
          rowsPerPage: Number(g('rowsPerPage') || 30),
          enabled: !box.querySelector('[data-f="enabled"]') ? true : box.querySelector('[data-f="enabled"]').checked
        });
      });
      return out;
    }

    /* 【cpvFilters 动态筛选 2026-11-04】关键词变化/手动拉取 → 取官方筛选项并重建表单。
       先 readForm() 把已填字段读回 conf.tasks，否则重建会丢未保存输入。 */
    v.querySelectorAll('[data-cpv-fetch]').forEach(function (b) {
      b.onclick = function () {
        var kwInput = b.closest('[data-task]').querySelector('input[data-f="keyword"]');
        var kw = kwInput ? kwInput.value.trim() : '';
        if (!kw) { toast('先在上方输入关键词'); return; }
        state.conf.tasks = readForm();
        b.textContent = '拉取中…';
        fetchCpvTree(kw, function () { renderFilter(); });
      };
    });
    v.querySelectorAll('input[data-f="keyword"]').forEach(function (inp) {
      var tmr = null;
      var tidx = (function () { var b = inp.closest('[data-task]'); return b ? Number(b.getAttribute('data-task')) : 0; })();
      var doFetch = function () {
        var kw = inp.value.trim();
        if (!kw) return;
        var key = String(kw).toLowerCase();
        /* 【修「打不了字」2026-11-05】关键词输入框 oninput 防抖回调里原来无条件 renderFilter()
           重建整个表单 —— 每次停手 600ms 就把输入框毁了（失焦 + 光标丢），用户还在打字就被打断，
           表现就是「还没打完就像按了回车」。现在：已有筛选项的直接 return（啥也不重建）；
           只有第一次取到这个词的筛选项时才重建一次，并且重建后恢复关键词输入框的焦点和光标，
           取回期间用户又改了词就放弃这次重建，交给下一轮。 */
        /* 【新建任务拉不到筛选项 2026-11-06】以前这里是 `if (cpvTree[key]) return;` ——
           只要这个词在缓存里就直接跳过，可新建任务的框还停在「关键词为空」的样子
           （只画了提示、没画下拉也没画「拉取筛选项」按钮），于是输入缓存过的词时
           既不拉取也不重画，用户看到的就是「什么都没有」。
           现在只有当框里画的正好是这个词时才跳过。 */
        var cpvBoxEl = inp.closest('[data-task]') && inp.closest('[data-task]').querySelector('[data-cpv-kw]');
        var cpvShown = cpvBoxEl ? String(cpvBoxEl.getAttribute('data-cpv-kw') || '') : '';
        if (cpvTree[key] && cpvShown === key) return;
        fetchCpvTree(kw, function () {
          if (inp.value.trim().toLowerCase() !== key) return;
          if (!cpvTree[key]) return;
          state.conf.tasks = readForm();
          var focusKw = (document.activeElement === inp);
          var ss = focusKw && typeof inp.selectionStart === 'number' ? inp.selectionStart : null;
          var se = focusKw && typeof inp.selectionEnd === 'number' ? inp.selectionEnd : null;
          renderFilter();
          if (focusKw) {
            var ne = document.querySelector('#__scan_view [data-task="' + tidx + '"] input[data-f="keyword"]');
            if (ne) { try { ne.focus(); if (ss != null) ne.setSelectionRange(ss, se); } catch (e) {} }
          }
        });
      };
      inp.oninput = function () {
        if (tmr) clearTimeout(tmr);
        tmr = setTimeout(doFetch, 600);
      };
      inp.onkeydown = function (e) {
        if (e.key === 'Enter') { if (tmr) clearTimeout(tmr); doFetch(); }
      };
    });
    v.querySelector('#__scan_add').onclick = function () {
      state.conf.tasks = readForm(); state.conf.tasks.push(newTask()); renderFilter();
    };
    v.querySelectorAll('.del').forEach(function (b) {
      b.onclick = function () {
        var i = Number(b.getAttribute('data-i'));
        state.conf.tasks = readForm(); state.conf.tasks.splice(i, 1); if (!state.conf.tasks.length) state.conf.tasks.push(newTask()); renderFilter();
      };
    });
    v.querySelectorAll('.chip').forEach(function (c) {
      c.onclick = function () {
        if (c.hasAttribute('data-hot')) return;   /* 热门城市单独处理 */
        c.className = c.className.indexOf('on') >= 0 ? 'chip' : 'chip on';
      };
    });
    /* ---------- 多选下拉（msel）交互 ---------- */
    /* 每个 msel 组件：btn 开关弹层 / checkbox 改 hidden + 摘要 / 全选 / 清空 / 完成。
       hidden input 是唯一数据源，readForm 的 pick() 直接读它，所以保存逻辑完全不用动。
       点组件外任意处关掉所有弹层（mousedown 捕获阶段，避免和 label 的默认行为打架）。 */
    function wireMsels(root) {
      root.querySelectorAll('.msel[data-msel]').forEach(function (m) {
        var fld = m.getAttribute('data-msel');
        var hid = m.querySelector('input[type=hidden]');
        var btn = m.querySelector('.msel-btn');
        var txt = m.querySelector('.ms-txt');
        var pop = m.querySelector('.msel-pop');
        var list = (state.catalog[fld] || (m.getAttribute('data-cpv-list') ? JSON.parse(m.getAttribute('data-cpv-list')) : []) || []);
        var val = function (q) { return String(q.v !== undefined ? q.v : q.key); };
        var label = function (v) {
          var o = list.filter(function (q) { return val(q) === String(v); })[0];
          return o ? o.label : v;
        };
        var render = function () {
          var arr = (hid.value || '').split(',').filter(Boolean);
          var s = arr.length ? '已选 ' + arr.length + ' 项：' + arr.map(label).join('、') : (m.getAttribute('data-ph') || '不限');
          txt.textContent = s;
          txt.className = 'ms-txt' + (arr.length ? '' : ' ph');
          pop.querySelectorAll('.mp-i').forEach(function (lab) {
            var cb = lab.querySelector('input');
            lab.className = 'mp-i' + (cb.checked ? ' on' : '');
          });
        };
        btn.onclick = function (e) {
          e.stopPropagation();
          var was = m.className.indexOf('open') >= 0;
          root.querySelectorAll('.msel.open').forEach(function (o) { o.className = 'msel'; });
          m.className = was ? 'msel' : 'msel open';
        };
        pop.querySelectorAll('input[type=checkbox]').forEach(function (cb) {
          cb.onchange = function () {
            var set = {};
            (hid.value || '').split(',').filter(Boolean).forEach(function (v) { set[v] = 1; });
            if (cb.checked) set[cb.value] = 1; else delete set[cb.value];
            /* 保持 CATALOG 里的原始顺序，避免保存后配置项顺序变来变去 */
            hid.value = list.map(val).filter(function (v) { return set[v]; }).join(',');
            render();
          };
        });
        var bar = pop.querySelector('.mp-bar');
        bar.querySelector('[data-msall]').onclick = function () { hid.value = list.map(val).join(','); render(); };
        bar.querySelector('[data-msnone]').onclick = function () { hid.value = ''; render(); };
        bar.querySelector('[data-msdone]').onclick = function () { m.className = 'msel'; };
        /* 占位文案存在组件上，render() 里取 */
        m.setAttribute('data-ph', btn.querySelector('.ms-txt').textContent);
      });
    }
    function wireGroups(root) {
      root.querySelectorAll('[data-grp]').forEach(function (g) {
        var gid = g.getAttribute('data-grp');
        var box = g.closest('[data-task]');
        var tidx = box ? box.getAttribute('data-task') : '0';
        var key = '__scan_grp_' + tidx + '_' + gid;
        var st = null;
        try { st = localStorage.getItem(key); } catch (e) {}
        if (st === '0') g.className = 'grp';
        else if (st === '1') g.className = 'grp open';
        var h = g.querySelector('[data-grp-tog]');
        if (!h) return;
        h.onclick = function () {
          var open = g.className.indexOf('open') >= 0;
          g.className = open ? 'grp' : 'grp open';
          try { localStorage.setItem(key, open ? '0' : '1'); } catch (e) {}
        };
      });
    }
    function wireSections(root) {
      var tabs = root.querySelectorAll('.secbar .sectab');
      var panes = root.querySelectorAll('.secpane');
      function activate(name) {
        tabs.forEach(function (t) { t.className = 'sectab' + (t.getAttribute('data-sec') === name ? ' on' : ''); });
        panes.forEach(function (p) { p.className = 'secpane' + (p.getAttribute('data-pane') === name ? ' on' : ''); });
        try { localStorage.setItem('__scan_sec', name); } catch (e) {}
      }
      tabs.forEach(function (t) {
        t.onclick = function () { activate(t.getAttribute('data-sec')); };
      });
      var saved = null;
      try { saved = localStorage.getItem('__scan_sec'); } catch (e) {}
      if (saved && /^[a-z0-9_-]+$/i.test(saved) && root.querySelector('.sectab[data-sec="' + saved + '"]')) {
        activate(saved);
      }
    }
    if (!window.__scanMselDocBound) {
      window.__scanMselDocBound = true;
      document.addEventListener('mousedown', function (e) {
        /* 捕获阶段（第 3 个参数 true）：label 会把 click 转发给里面的 checkbox，
           而 checkbox 的 change 又要冒泡回 label，用冒泡阶段会在关弹层之前
           先把这一跳当成"点在组件外"，导致刚勾上就立刻收起。 */
        var t = e.target;
        while (t && t !== document.body) {
          if (t.classList && String(t.className).indexOf && String(t.className).indexOf('msel') >= 0) return;
          if (t.getAttribute && t.getAttribute('data-msel')) return;
          t = t.parentNode;
        }
        document.querySelectorAll('#__scan_panel .msel.open').forEach(function (o) { o.className = 'msel'; });
      }, true);
    }

    /* 热门城市：点一下即设定省+市，并取消同一任务的其它热门城市高亮 */
    v.querySelectorAll('.chip[data-hot]').forEach(function (c) {
      c.onclick = function () {
        var box = c.closest('[data-task]');
        var parts = c.getAttribute('data-hot').split('|');
        box.querySelectorAll('.chip[data-hot]').forEach(function (x) { x.className = 'chip'; });
        c.className = 'chip on';
        var ps = box.querySelector('[data-f="province"]');
        var cs = box.querySelector('[data-f="city"]');
        var as = box.querySelector('[data-f="area"]');
        if (ps) ps.value = parts[0];
        if (cs) { cs.innerHTML = cityOpts(parts[0], parts[1]); cs.value = parts[1] || ''; }
        if (as) { as.innerHTML = areaOpts(parts[0], parts[1] || '', ''); as.value = ''; }
      };
    });
    /* 省份变化：联动城市下拉，并同步热门城市高亮 */
    v.querySelectorAll('[data-f="province"]').forEach(function (ps) {
      ps.onchange = function () {
        var box = ps.closest('[data-task]');
        var cs = box.querySelector('[data-f="city"]');
        var as = box.querySelector('[data-f="area"]');
        if (cs) { cs.innerHTML = cityOpts(ps.value, ''); cs.value = ''; }
        if (as) { as.innerHTML = areaOpts(ps.value, '', ''); as.value = ''; }
        box.querySelectorAll('.chip[data-hot]').forEach(function (x) {
          var p = x.getAttribute('data-hot').split('|');
          x.className = (p[0] === ps.value && !p[1]) ? 'chip on' : 'chip';
        });
        updateRegCount(box);
      };
    });
    /* 城市变化：同步热门城市高亮 */
    v.querySelectorAll('[data-f="city"]').forEach(function (cs) {
      cs.onchange = function () {
        var box = cs.closest('[data-task]');
        var ps = box.querySelector('[data-f="province"]');
        var as = box.querySelector('[data-f="area"]');
        if (as) { as.innerHTML = areaOpts(ps ? ps.value : '', cs.value, ''); as.value = ''; }
        box.querySelectorAll('.chip[data-hot]').forEach(function (x) {
          var p = x.getAttribute('data-hot').split('|');
          x.className = (p[0] === (ps ? ps.value : '') && (p[1] || '') === cs.value) ? 'chip on' : 'chip';
        });
        updateRegCount(box);
      };
    });
    /* 区县变化 */
    v.querySelectorAll('[data-f="area"]').forEach(function (as) {
      as.onchange = function () {
        var box = as.closest('[data-task]');
        box.querySelectorAll('.chip[data-hot]').forEach(function (x) { x.className = 'chip'; });
        updateRegCount(box);
      };
    });
    /* 显示当前可选数量，方便确认不是只有几个 */
    function updateRegCount(box){
      var ps = box.querySelector('[data-f="province"]');
      var cs = box.querySelector('[data-f="city"]');
      var as = box.querySelector('[data-f="area"]');
      var el = box.querySelector('.__scan_regcount');
      if (!el) return;
      var prov = ps ? ps.value : '';
      var city = cs ? cs.value : '';
      var nc = citiesOf(prov).length;
      var na = areasOf(prov, city).length;
      var txt = '';
      if (prov) txt += nc + ' 市';
      if (prov && city) txt += ' / ' + na + ' 区县';
      el.textContent = txt;
    }
    /* 初始渲染时也显示一次数量 */
    v.querySelectorAll('[data-task]').forEach(function (box) { updateRegCount(box); });
    /* 推送卡片的按钮要等 innerHTML 落地后再绑 */
    bindNotifyUI();
    /* 清除地区 */
    v.querySelectorAll('.__scan_clearregion').forEach(function (b) {
      b.onclick = function () {
        var box = b.closest('[data-task]');
        var ps = box.querySelector('[data-f="province"]');
        var cs = box.querySelector('[data-f="city"]');
        var as = box.querySelector('[data-f="area"]');
        if (ps) ps.value = '';
        if (cs) { cs.innerHTML = cityOpts('', ''); cs.value = ''; }
        if (as) { as.innerHTML = areaOpts('', '', ''); as.value = ''; }
        box.querySelectorAll('.chip[data-hot]').forEach(function (x) { x.className = 'chip'; });
      };
    });
    v.querySelector('#__scan_save').onclick = function () {
      state.conf.tasks = readForm();
      var bad = state.conf.tasks.find(function (t) { return !t.keyword; });
      if (bad) { toast('有任务没填关键词'); return; }
      /* 商贩自动识别参数：以前界面上没有入口，只能手改 config.json 再重启。
         现在跟着"保存并生效"一起提交，服务端 merge 进 config（见 monitor.cjs 的
         ["intervalSeconds","jitterSeconds","notify","publishTimeOffsetHours",
          "autoBlockSellers","autoBlockMinCount","autoBlockWindowDays",
          "autoBlockByName","autoBlockByDeals","autoBlockMinDeals",
          "autoBlockByShop","autoBlockMinItems","autoBlockMaxProbePerRound"] 白名单）。
         注意：这些键都不在 sigOfTask 里，所以改它们不会触发清库重建。 */
      var abMin = document.getElementById('__scan_abmin');
      var abDays = document.getElementById('__scan_abdays');
      var abOn = document.getElementById('__scan_abon');
      var abHard = document.getElementById('__scan_abhard');
      var abName = document.getElementById('__scan_abname');
      var abDeals = document.getElementById('__scan_abdeals');
      var abMDeal = document.getElementById('__scan_abmdeal');
      var abShop = document.getElementById('__scan_abshop');
      var abMItems = document.getElementById('__scan_abmitems');
      var abProbe = document.getElementById('__scan_abprobe');
      /* 【修 BUG-A】保存时带清库令牌：服务端只有在 confirmClear===REBUILD 时才会清
         被改条件的那个任务的旧命中记录。少了它，服务端只改配置、不动数据（防误清）。 */
      var payload = { tasks: state.conf.tasks, confirmClear: 'REBUILD' };
      if (abMin) payload.autoBlockMinCount = Math.max(2, Math.min(200, Number(abMin.value) || 5));
      if (abDays) payload.autoBlockWindowDays = Math.max(1, Math.min(30, Number(abDays.value) || 7));
      if (abOn) payload.autoBlockSellers = !!abOn.checked;
      if (abHard) payload.autoBlockHardShops = !!abHard.checked;
      if (abName) payload.autoBlockByName = !!abName.checked;
      if (abDeals) payload.autoBlockByDeals = !!abDeals.checked;
      if (abMDeal) payload.autoBlockMinDeals = Math.max(1, Math.min(99999, Number(abMDeal.value) || 100));
      if (abShop) payload.autoBlockByShop = !!abShop.checked;
      if (abMItems) payload.autoBlockMinItems = Math.max(1, Math.min(9999, Number(abMItems.value) || 40));
      if (abProbe) payload.autoBlockMaxProbePerRound = Math.max(0, Math.min(40, Number(abProbe.value) || 0));
      /* 推送配置：只收集用户实际填了的字段（空串 = 保留旧值，见服务端 mergeNotifyConfig）。
         凭据类 input 初始 value="" 且 placeholder 写"已配置"，所以留空天然表示"不改"。 */
      payload.notify = readNotifyForm();
      /* 基线补货时效闸门：0 = 不过滤（旧行为），默认 24 小时 */
      var seedAgeEl = document.getElementById('__scan_seedage');
      if (seedAgeEl) payload.seedMaxAgeHours = Math.max(0, Math.min(720, Number(seedAgeEl.value) || 0));
      /* 命中精度四项：都不在 sigOfTask 里，改完只影响下一轮，不会触发清库。
         注意 0 是合法值（0=关闭闸门），不能用 Number(v)||默认值，否则用户填 0 会被顶回默认。 */
      var incPagesEl = document.getElementById('__scan_incpages');
      if (incPagesEl) { var iv = incPagesEl.value.trim(); payload.incrementalPages = iv === '' ? 3 : Math.max(1, Math.min(10, Number(iv) || 3)); }
      var freshAgeEl = document.getElementById('__scan_freshage');
      if (freshAgeEl) { var fv = freshAgeEl.value.trim(); payload.freshMaxAgeHours = fv === '' ? 24 : Math.max(0, Math.min(720, Number(fv) || 0)); }
      var phPriceEl = document.getElementById('__scan_phpricemax');
      if (phPriceEl) { var pv = phPriceEl.value.trim(); payload.placeholderPriceMax = pv === '' ? 10 : Math.max(0, Math.min(1000, Number(pv) || 0)); }
      var strictStEl = document.getElementById('__scan_strictstorage');
      if (strictStEl) payload.storageStrict = !!strictStEl.checked;
      /* 重启积压闸门两项：0 也是合法值（0=不限制），不能用 Number(v)||默认值 */
      var smEl = document.getElementById("__scan_startmode");
      if (smEl) { payload.startMode = (String(smEl.value) === "auto") ? "auto" : "hold"; }
      var rgEl = document.getElementById("__scan_resumegap");
      if (rgEl) { var rgv = rgEl.value.trim(); payload.resumeMinGapSec = rgv === "" ? 180 : Math.max(0, Math.min(3600, Math.round(Number(rgv) || 0))); }
      var noEl = document.getElementById('__scan_nighton');
      if (noEl) payload.nightSlowEnabled = !!noEl.checked;
      var nsEl = document.getElementById('__scan_nightstart');
      if (nsEl) { var nsv = nsEl.value.trim(); payload.nightStartHour = nsv === '' ? 0 : Math.max(0, Math.min(23, Math.round(Number(nsv) || 0))); }
      var neEl = document.getElementById('__scan_nightend');
      if (neEl) { var nev = neEl.value.trim(); payload.nightEndHour = nev === '' ? 7 : Math.max(0, Math.min(23, Math.round(Number(nev) || 0))); }
      var niEl = document.getElementById('__scan_nightint');
      if (niEl) { var niv = niEl.value.trim(); payload.nightIntervalSeconds = niv === '' ? 1080 : Math.max(60, Math.min(7200, Math.round(Number(niv) || 1080))); }
      /* 【基线节奏 2026-11-04】四个原来只能手改 config.json 的键。
         注意 deepSweep / autoOpen / showExistingOnFirstRun 默认都是 true，
         用 "!== false" 判断，不能写 if(el) payload.x = el.checked（那样未渲染时会变成 false）。 */
      var dsEl = document.getElementById('__scan_deepsweep');
      if (dsEl) payload.deepSweep = !!dsEl.checked;
      var dmpEl = document.getElementById('__scan_deepmaxpages');
      if (dmpEl) { var dmpv = dmpEl.value.trim(); payload.deepMaxPages = dmpv === '' ? 50 : Math.max(1, Math.min(50, Math.round(Number(dmpv) || 50))); }
      var dprEl = document.getElementById('__scan_deepperround');
      if (dprEl) { var dprv = dprEl.value.trim(); payload.deepPagesPerRound = dprv === '' ? 3 : Math.max(1, Math.min(20, Math.round(Number(dprv) || 3))); }
      var dgEl = document.getElementById('__scan_deepgapms');
      if (dgEl) { var dgv = dgEl.value.trim(); payload.deepPageGapMs = dgv === '' ? 4000 : Math.max(1200, Math.min(60000, Math.round(Number(dgv) || 4000))); }
      /* 【其他开关 2026-11-04】 */
      var mdrEl = document.getElementById('__scan_maxdescround');
      if (mdrEl) { var mdrv = mdrEl.value.trim(); payload.maxDescPerRound = mdrv === '' ? 15 : Math.max(0, Math.min(30, Math.round(Number(mdrv) || 0))); }
      var aoEl = document.getElementById('__scan_autoopen');
      if (aoEl) payload.autoOpen = !!aoEl.checked;
      var seEl = document.getElementById('__scan_showexisting');
      if (seEl) payload.showExistingOnFirstRun = !!seEl.checked;
      var bootAgeEl = document.getElementById('__scan_bootage');
      if (bootAgeEl) { var bav = bootAgeEl.value.trim(); payload.bootPushMaxAgeHours = bav === '' ? 2 : Math.max(0, Math.min(72, Number(bav) || 0)); }
      var bootCntEl = document.getElementById('__scan_bootcnt');
      if (bootCntEl) { var bcv = bootCntEl.value.trim(); payload.bootPushMaxCount = bcv === '' ? 15 : Math.max(0, Math.min(50, Number(bcv) || 0)); }
      /* 【首次全量推 二次确认 2026-11-04】这是唯一会造成「手机连响几十次」的开关。
         用户 11/2 就被这个刷过屏（当时 maxItemsPerMessage=1，几十条在售 = 几十次通知）。
         只在「关→开」时拦一次；已经是开的、再保存不该反复弹。 */
      var wasShowExisting = !(state.conf && state.conf.showExistingOnFirstRun === false);
      if (payload.showExistingOnFirstRun === true && wasShowExisting === false) {
        var okGo = window.confirm(
          '确定要打开「首次/改条件时把当前在售全部推一遍手机」吗？\n\n' +
          '· 当前在售有多少条，手机就会连响多少次\n' +
          '· 每条通知之间没有间隔（受「每条几条」设置影响）\n\n' +
          '如果只是想看看有什么货，直接在面板里翻列表就行，不用开这个。'
        );
        if (!okGo) {
          payload.showExistingOnFirstRun = false;
          try { var seEl2 = document.getElementById('__scan_showexisting'); if (seEl2) seEl2.checked = false; } catch (e) {}
          toast('已取消：保持静默建立基线');
          return;
        }
      }
      toast('保存中...');
      fetch('/__scan/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
        .then(function (r) { return r.json(); })
        .then(function (d) { if (d.ok) { toast('已生效，下一轮扫描即刻使用'); setTimeout(loadHits, 400); state.tab = 'list'; switchTab(); } else toast('失败:' + d.error); })
        .catch(function (e) { toast('失败:' + e.message); });
    };
  }

  function taskForm(t, i) {
    var opts = function (list, val, vk, lk) { return list.map(function (o) { var v = vk ? o[vk] : o; var l = lk ? o[lk] : o; return '<option value="' + esc(v) + '"' + (String(v) === String(val) ? ' selected' : '') + '>' + esc(l) + '</option>'; }).join(''); };
    /* 多选下拉：收起时显示"已选 N 项：A、B"，点开是勾选清单 + 全选/清空。
       仍然写 hidden input（data-f 同名）→ readForm 的 pick() 不用改，语义完全不变。
       说明：list 项可能是 {key,label}（筛选标签）或 {v,label}（品牌/容量/版本），
       取值时统一按 q.v!==undefined ? q.v : q.key，和原 chips 取值逻辑一致。 */
    var msel = function (fld, list, sel, placeholder) {
      var selN = (sel || []).length;
      var txt = selN ? '已选 ' + selN + ' 项：' + (sel || []).map(function (v) {
        var o = (list || []).filter(function (q) { return String((q.v !== undefined ? q.v : q.key)) === String(v); })[0];
        return o ? o.label : v;
      }).join('、') : placeholder;
      var items = (list || []).map(function (q) {
        var val = (q.v !== undefined) ? q.v : q.key;
        var on = (sel || []).indexOf(val) >= 0;
        return '<label class="mp-i' + (on ? ' on' : '') + '"><input type="checkbox" value="' + esc(val) + '"' + (on ? ' checked' : '') + '>'
          + '<span>' + esc(q.label) + '</span></label>';
      }).join('');
      return '<div class="msel" data-msel="' + fld + '">'
        + '<input type="hidden" data-f="' + fld + '" value="' + esc((sel || []).join(',')) + '">'
        + '<button type="button" class="msel-btn"><span class="ms-txt' + (selN ? '' : ' ph') + '">' + esc(txt) + '</span><span class="ms-arw">▼</span></button>'
        + '<div class="msel-pop">'
        + '<div class="mp-bar"><span data-msall>全选</span><span data-msnone>清空</span><span data-msdone>完成</span></div>'
        + items + '</div></div>';
    };
    /* 【cpvFilters 动态筛选 2026-11-04】动态筛选项下拉：复用 msel 的 DOM 结构，
       选项列表来自官方下发的 tabList（data-cpv-list），不是 catalog 里的手机词表。 */
    var cpvMsel = function (pid, values, sel) {
      var list = (values || []).map(function (q) { return { v: String(q.vid != null ? q.vid : ''), label: q.label || String(q.vid != null ? q.vid : '') }; });
      var selN = (sel || []).length;
      var txt = selN ? '已选 ' + selN + ' 项：' + (sel || []).map(function (v) {
        var o = list.filter(function (q) { return String(q.v) === String(v); })[0];
        return o ? o.label : v;
      }).join('、') : '不限';
      var items = list.map(function (q) {
        var on = (sel || []).indexOf(String(q.v)) >= 0;
        return '<label class="mp-i' + (on ? ' on' : '') + '"><input type="checkbox" value="' + esc(q.v) + '"' + (on ? ' checked' : '') + '>'
          + '<span>' + esc(q.label) + '</span></label>';
      }).join('');
      return '<div class="msel" data-msel="cpv:' + esc(pid) + '" data-cpv-list="' + esc(JSON.stringify(list)) + '">'
        + '<input type="hidden" data-f="cpv:' + esc(pid) + '" value="' + esc((sel || []).join(',')) + '">'
        + '<button type="button" class="msel-btn"><span class="ms-txt' + (selN ? '' : ' ph') + '">' + esc(txt) + '</span><span class="ms-arw">▼</span></button>'
        + '<div class="msel-pop">'
        + '<div class="mp-bar"><span data-msall>全选</span><span data-msnone>清空</span><span data-msdone>完成</span></div>'
        + items + '</div></div>';
    };
    var cpvBox = function (t) {
      var kw = String(t.keyword || '').trim();
      /* 【新建任务拉不到筛选项 2026-11-06】记下这个框按哪个词画的。
         空词时是空串；输入关键词后靠它判断「需不需要重画」。 */
      var cpvShownKw = String(kw).toLowerCase();
      var groups = kw ? (cpvTree[String(kw).toLowerCase()] || []) : [];
      var header = '<div style="display:flex;align-items:center;gap:10px;justify-content:space-between">'
        + '<span style="font-size:13px;font-weight:600;color:#1d1d1f">官方筛选项（跟着关键词走）</span>'
        + (kw ? '<button type="button" class="btn" data-cpv-fetch style="padding:4px 10px;font-size:12px">' + (groups.length ? '重新拉取' : '拉取筛选项') + '</button>' : '')
        + '</div>';
      var body;
      if (!kw) {
        body = '<div class="tip" style="font-size:11px;line-height:1.7;color:#8e8e93">先在上方输入关键词，这里会自动出现闲鱼官网搜这个词时的那排筛选项（品牌 / 容量 / 版本 / 成色 / 尺码…），勾选后由服务端按类目属性精准筛。</div>';
      } else if (!groups.length) {
        body = '<div class="tip" style="font-size:11px;line-height:1.7;color:#8e8e93">关键词「' + esc(t.keyword) + '」的筛选项还没取到。点右上角「拉取筛选项」，或保存后等程序扫一轮，会自动拿到。</div>';
      } else {
        body = '';
        for (var i = 0; i < groups.length; i += 3) {
          body += '<div class="row">';
          var j = i;
          for (; j < i + 3 && j < groups.length; j++) {
            var g = groups[j];
            body += '<div><span class="lb">' + esc(g.pname || g.pid) + '</span>' + cpvMsel(g.pid, g.values || [], (t.cpvFilters && t.cpvFilters[g.pid]) || []) + '</div>';
          }
          for (; j < i + 3; j++) body += '<div></div>';
          body += '</div>';
        }
      }
      return '<div class="fr" style="margin-bottom:12px" data-cpv-kw="' + esc(cpvShownKw) + '">' + header + body + '</div>';
    };
    var provOpts = function (cur) {
      var groups = state.catalog.regionGroups || [];
      var out = '';
      groups.forEach(function (g) {
        out += '<optgroup label="' + esc(g.name) + '">';
        (g.list || []).forEach(function (it) {
          out += '<option value="' + esc(it.p) + '"' + (it.p === cur ? ' selected' : '') + '>' + esc(it.p) + '</option>';
        });
        out += '</optgroup>';
      });
      return out;
    };
    var hotChips = function (t2) {
      return (state.catalog.hotCities || []).map(function (h) {
        var on = (t2.province === h.province) && ((t2.city || '') === (h.city || ''));
        return '<div class="chip' + (on ? ' on' : '') + '" data-hot="' + esc(h.province) + '|' + esc(h.city) + '">' + esc(h.label) + '</div>';
      }).join('');
    };
    var grpSummary = function (t2) {
      var parts = [];
      parts.push(t2.province ? (t2.province + (t2.city ? ' · ' + t2.city : '') + (t2.area ? ' · ' + t2.area : '')) : '全国');
      parts.push((t2.minPrice != null || t2.maxPrice != null)
        ? ('¥' + (t2.minPrice != null ? t2.minPrice : '') + ' ~ ' + (t2.maxPrice != null ? t2.maxPrice : ''))
        : '价格不限');
      return parts.join(' · ');
    };
    var grp = function (gid, title, summary, body) {
      return '<div class="grp" data-grp="' + gid + '">'
        + '<div class="grp-h" data-grp-tog><span class="grp-chev">▶</span><span class="grp-t">' + esc(title) + '</span><span class="grp-s">' + esc(summary) + '</span></div>'
        + '<div class="grp-b">' + body + '</div></div>';
    };
    var generalBody = '<div style="margin-bottom:12px"><span class="lb">热门城市（点一下即选）</span><div class="chips">' + hotChips(t) + '</div></div>'
      + '<div class="row" style="margin-top:0">'
      + '<div><span class="lb">省份</span><select data-f="province" class="__scan_prov"><option value="">不限</option>' + provOpts(t.province) + '</select></div>'
      + '<div><span class="lb">城市</span><select data-f="city" class="__scan_city">' + cityOpts(t.province, t.city) + '</select></div>'
      + '<div><span class="lb">区 / 县</span><select data-f="area" class="__scan_area">' + areaOpts(t.province, t.city, t.area) + '</select></div>'
      + '</div>'
      + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">'
      + '<button type="button" class="btn __scan_clearregion" style="flex:0 0 auto">清除地区</button>'
      + '<span class="__scan_regcount" style="font-size:11px;color:#8e8e93;white-space:nowrap"></span>'
      + '</div>'
      + '<div class="row">'
      + '<div><span class="lb">最低价</span><input type="number" data-f="minPrice" value="' + (t.minPrice == null ? '' : t.minPrice) + '" placeholder="不限"></div>'
      + '<div><span class="lb">最高价</span><input type="number" data-f="maxPrice" value="' + (t.maxPrice == null ? '' : t.maxPrice) + '" placeholder="不限"></div>'
      + '<div><span class="lb">每轮取几条</span><input type="number" data-f="rowsPerPage" value="' + (t.rowsPerPage || 30) + '" min="5" max="30"></div>'
      + '</div>'
      + '<div class="row">'
      + '<div><span class="lb">发布时间（官网「新发布」）</span><select data-f="timeSort">' + opts(state.catalog.publishDays || [], String(Number(t.publishDays || 0)), 'v', 'label') + '</select></div>'
      + '<div><span class="lb">排序（官网「综合」）</span><select data-f="sort">' + opts(state.catalog.sorts, t.sort || 'default', 'key', 'label') + '</select></div>'
      + '<div><span class="lb">价格排序（官网「价格」）</span><select data-f="priceSort">' + opts(state.catalog.priceSorts || [{ key: '', label: '不限' }], t.priceSort || '', 'key', 'label') + '</select></div>'
      + '</div>'
      + '<div class="row">'
      + '<div><span class="lb">筛选标签（官网顶栏那排，可多选同时生效）</span>' + msel('quickFilters', state.catalog.quickFilters, t.quickFilters, '不限') + '</div>'
      + '<div><span class="lb">卖家信用</span><select data-f="credit">' + opts(state.catalog.credits || [], t.credit || '', 'v', 'label') + '</select></div>'
      + '<div></div>'
      + '</div>'
      + '<div class="row2" style="margin-top:12px">'
      + '<div><span class="lb">必须包含关键词（标题里都要有）</span><input type="text" data-f="mustContain" value="' + esc((t.mustContain || []).join(',')) + '" placeholder="如：iphone,国行"></div>'
      + '<div><span class="lb">扫描节奏</span><div class="tip" style="font-size:11px;line-height:1.6;color:#8e8e93">'
      + '每轮最多翻 ' + (state.conf.maxPages || 4) + ' 页；间隔 ' + (state.conf.intervalSeconds || 240) + ' 秒。<br>'
      + '这两项在 config.json 里改（改完重启监控生效），面板不改它，避免误调把风控触发。'
      + '</div></div>'
      + '</div>';
    var blockBody = '<div class="row2" style="margin-top:0">'
      + bwEditor('excludeWords', '屏蔽标题词（标题里有就不要，快，不花请求）', t.excludeWords, '标题本地即时过滤')
      + bwEditor('descExcludeWords', '屏蔽内容词（商品完整页正文里有就不要）', t.descExcludeWords, '要读详情，只对新商品执行')
      + bwEditor('sellerBlockWords', '屏蔽卖家词（卖家昵称里有就不要）', t.sellerBlockWords, '比卖家昵称，本地即时过滤')
      + '</div>'
      + '<div class="row2" style="margin-top:10px">'
      + '<div class="tip" style="font-size:11px;line-height:1.6;color:#8e8e93">'
      + '标签上的「命中 N」= 这个词到现在为止拦掉过多少条商品（0 命中的会变灰，可以考虑删）。<br>'
      + '输入框里敲<b>回车</b>或<b>逗号</b>就变成一个标签；直接从别处<b>粘贴一串</b>会自动拆成多个标签；点标签上的 <b>×</b> 删单个。'
      + '</div></div>';
    var blkSummary = '已设 ' + (t.excludeWords || []).length + '+' + (t.descExcludeWords || []).length + '+' + (t.sellerBlockWords || []).length + ' 个词';
    return '<div class="fr" data-task="' + i + '">'
      + '<div class="hd"><span class="n">任务 ' + (i + 1) + '</span>'
      + '<span class="tn" title="任务名（自动生成，作内部标识）">' + esc(t.name || '未命名') + '</span>'
      + '<input type="hidden" data-f="name" value="' + esc(t.name) + '">'
      + '<label style="font-size:12px;color:#8e8e93;display:flex;align-items:center;gap:5px"><input type="checkbox" data-f="enabled"' + (t.enabled === false ? '' : ' checked') + '>启用</label>'
      + '<button class="del" data-i="' + i + '">删除</button></div>'
      + '<div class="row">'
      + '<div><span class="lb">搜索关键词</span><input type="text" data-f="keyword" value="' + esc(t.keyword) + '" placeholder="如：苹果"></div>'
      + '<div></div>'
      + '<div></div>'
      + '</div>'
      + cpvBox(t)
      + grp('general', '通用筛选', grpSummary(t), generalBody)
      + grp('block', '屏蔽词筛选', blkSummary, blockBody)
      + '</div>';
  }


    return {
      loadCpvCache: loadCpvCache,
      fetchCpvTree: fetchCpvTree,
      openFilter: openFilter,
      newTask: newTask,
      bwEditor: bwEditor,
      wireBwEditors: wireBwEditors,
      renderFilter: renderFilter,
      taskForm: taskForm
    };
  };
})(typeof window !== 'undefined' ? window : globalThis);
