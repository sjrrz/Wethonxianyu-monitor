/* 闲鱼扫货监控 - 面板主入口（瘦身版）
   两种运行方式，同一份脚本：
     ① 注入模式：由 monitor.cjs 塞进宿主页面（Ydisks闲鱼助手），在左侧导航长出【扫货监控】按钮
     ② 独立模式：panel\index.html 引入本脚本时先设 window.__SCAN_STANDALONE=true，
        此时不去找宿主侧边栏，直接把全屏面板渲染出来（不依赖任何外部 CSS 框架）
   样式已拆至 panel/style.css；业务逻辑已按职责纯搬家拆至：
     panel/utils.js · panel/seller.js · panel/notify-ui.js · panel/settings.js · panel/list.js */
(function () {
  if (window.__scanPanelLoaded) return;
  window.__scanPanelLoaded = true;

  var ns = window.__SCAN_PANEL || {};
  var U = ns.utils;
  if (!U || !ns.createSeller || !ns.createNotifyUI || !ns.createSettings || !ns.createList) {
    throw new Error('面板子模块未加载完整，请重启监控后刷新页面');
  }

  /* 独立模式：没有宿主页面，面板必须自启；且"关闭"按钮没有意义（关了就是白屏） */
  var STANDALONE = !!window.__SCAN_STANDALONE;

  var NAV_LABEL = '扫货监控';
  var PANEL_ID = '__scan_panel';
  var ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-[19px] w-[19px]"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg>';

  var TW_KEY = '__scan_timewin';
  var TW_OPTS = [1, 3, 6, 12, 24, 0];
  var savedTimeWin = 24;
  try {
    var __twSaved = parseInt(window.localStorage.getItem(TW_KEY), 10);
    if (isFinite(__twSaved) && __twSaved >= 0) savedTimeWin = __twSaved;
  } catch (e) { }

  /* 跨模块共享运行态（单一事实来源） */
  var state = {
    catalog: null,
    conf: null,
    tab: 'list',
    scopeMode: 'all',
    timeWin: savedTimeWin,
    sbManageOpen: false
  };

  /* 时间钟状态：当前时间 / 上次跳变 / 距下次刷新 */
  var clockState = { last: null, next: null, rate: 0, hold: false, holdMin: 0 };

  var getAside = function () { return document.querySelector('aside.fixed'); };
  var getNav = function () { return document.querySelector('nav[aria-label="主导航"]'); };
  var isCollapsed = function () { var a = getAside(); return !!(a && a.className.indexOf('w-16') !== -1); };

  var twLabelOf = U.twLabelOf;
  var esc = U.esc;
  var safeHttpUrl = U.safeHttpUrl;
  var grpWrap = U.grpWrap;
  var fmt = U.fmt;
  var agoText = U.agoText;
  var parsePublishAt = U.parsePublishAt;
  var publishMsOf = U.publishMsOf;
  var minsText = U.minsText;
  var cdText = U.cdText;
  var clockText = U.clockText;
  var hmsText = U.hmsText;
  var fmtDur = U.fmtDur;
  var spTime = U.spTime;
  var toast = U.toast;
  var readAtOf = U.readAtOf;

  var reg = U.createRegionHelpers(function () { return state.catalog; });

  /* 样式表已拆至 panel/style.css；独立模式由 index.html 直接 <link> 引入，注入模式在此按需补挂。 */
  function addStyle() {
    if (document.getElementById('__scan_css')) return;
    var lk = document.createElement('link');
    lk.id = '__scan_css';
    lk.rel = 'stylesheet';
    lk.href = '/__scan/style.css';
    document.head.appendChild(lk);
  }

  /* 组装各子模块（通过闭包转发解决 loadHits <-> openFilter 双向调用） */
  var listMod = null;
  var settingsMod = null;
  function loadHits() { return listMod.loadHits(); }
  function hideUndo() { return listMod.hideUndo(); }
  function showAbout() { return listMod.showAbout(); }
  function openFilter() { return settingsMod.openFilter(); }

  var sellerMod = ns.createSeller({
    state: state,
    esc: esc,
    safeHttpUrl: safeHttpUrl,
    spTime: spTime,
    toast: toast,
    loadHits: loadHits
  });

  var notifyMod = ns.createNotifyUI({
    state: state,
    esc: esc
  });

  settingsMod = ns.createSettings({
    state: state,
    esc: esc,
    grpWrap: grpWrap,
    toast: toast,
    citiesOf: reg.citiesOf,
    areasOf: reg.areasOf,
    cityOpts: reg.cityOpts,
    areaOpts: reg.areaOpts,
    notifyCard: notifyMod.notifyCard,
    readNotifyForm: notifyMod.readNotifyForm,
    bindNotifyUI: notifyMod.bindNotifyUI,
    switchTab: switchTab,
    loadHits: loadHits
  });

  listMod = ns.createList({
    state: state,
    PANEL_ID: PANEL_ID,
    TW_KEY: TW_KEY,
    TW_OPTS: TW_OPTS,
    clockState: clockState,
    esc: esc,
    safeHttpUrl: safeHttpUrl,
    fmt: fmt,
    agoText: agoText,
    parsePublishAt: parsePublishAt,
    publishMsOf: publishMsOf,
    minsText: minsText,
    hmsText: hmsText,
    twLabelOf: twLabelOf,
    readAtOf: readAtOf,
    toast: toast,
    startClock: startClock,
    updateLoginBar: updateLoginBar,
    updateLoginBadge: updateLoginBadge,
    openFilter: openFilter,
    SB_OPEN_KEY: sellerMod.SB_OPEN_KEY,
    SB_SEEN_KEY: sellerMod.SB_SEEN_KEY,
    sbLSGet: sellerMod.sbLSGet,
    sbLSSet: sellerMod.sbLSSet,
    wireSellerBar: sellerMod.wireSellerBar,
    wireLookBtns: sellerMod.wireLookBtns
  });

  /* 每秒刷新时间钟：当前时间 · 上次刷新 · 距下次 mm:ss */
  function tickClock() {
    var el = document.getElementById('__scan_clock');
    if (!el) return;
    var now = new Date(), s = clockState;
    var done = s.last ? fmtDur(now - s.last) : '—';
    var left = s.next ? Math.round((s.next - now) / 1000) : null;
    var over = (s.next && now > s.next) ? Math.abs(Math.round((now - s.next) / 1000)) : 0;
    if (s.hold) {
      el.innerHTML = '⏸ <b style="color:#007aff">待命中</b> · 当前 <b style="color:#1d1d1f">' + clockText(now) + '</b>'
        + ' <span style="color:#c7c7cc">|</span> 本次启动<b style="color:#007aff">没有发出任何搜索请求</b>'
        + (s.holdMin ? ' <span style="color:#8e8e93">（已待命 ' + s.holdMin + ' 分钟）</span>' : '')
        + ' <span style="color:#c7c7cc">|</span> 点右上角「▶ 开始监控」继续';
      return;
    }
    el.innerHTML = '当前 <b style="color:#1d1d1f">' + clockText(now) + '</b>'
      + ' <span style="color:#c7c7cc">|</span> 上次刷新 <b style="color:#1d1d1f">' + (s.last ? clockText(s.last) : '—') + '</b>'
      + ' <span style="color:#8e8e93">（' + done + '前）</span>'
      + ' <span style="color:#c7c7cc">|</span> ' + (s.next
        ? (over > 0
          ? '<span style="color:#007aff">本轮到点，正在取数…（已 ' + cdText(over) + '）</span>'
          : '距下次刷新 <b style="color:#007aff">' + cdText(left) + '</b> <span style="color:#8e8e93">（' + hmsText(s.next.toISOString()).hm + '）</span>')
        : '距下次刷新 <b style="color:#8e8e93">待定</b>');
  }
  function startClock() {
    tickClock();
    if (!window.__scan_clock_tm) window.__scan_clock_tm = setInterval(function () {
      if (!document.getElementById(PANEL_ID)) { clearInterval(window.__scan_clock_tm); window.__scan_clock_tm = null; return; }
      tickClock();
    }, 1000);
  }

  /* ---------- 面板骨架 ---------- */
  function buildPanel() {
    if (document.getElementById(PANEL_ID)) return document.getElementById(PANEL_ID);
    addStyle();
    var el = document.createElement('div');
    el.id = PANEL_ID;
    el.innerHTML = '<div class="wrap">'
      /* 登录失效横幅：默认 display:none，由 loadHits() 按服务端 fresh.loginBad 决定是否显示 */
      + '<div class="loginbar" id="__scan_loginbar">'
      + '<div class="lb-h"><span style="font-size:15px">⚠</span> 登录已失效，现在抓不到新货</div>'
      + '<div class="lb-d" id="__scan_loginbar_txt"></div>'
      + '<div class="lb-f">'
      + '<button class="lb-btn" id="__scan_relogin">扫码登录（面板内直接扫）</button>'
      + '<button class="lb-btn2" id="__scan_relogin_old">用浏览器窗口登录</button>'
      + '<div class="lb-alt">点<b>扫码登录</b>：这里直接出一个二维码，手机闲鱼扫一下就好 —— <b>不会停掉监控，也不用重启</b>。<br>'
      + '（想用老办法也行：点<b>用浏览器窗口登录</b>，或者关掉本页双击 <code>3-重新登录并恢复.cmd</code>）</div>'
      + '</div></div>'
      /* 远程停用公告：默认 display:none，由 loadHits() 按服务端 remote.status 决定是否显示 */
      + '<div class="remotebar" id="__scan_remotebar">'
      + '<div class="rb-h"><span style="font-size:15px">🚫</span> <span id="__scan_remote_title">程序已暂停</span></div>'
      + '<div class="rb-d" id="__scan_remote_txt"></div>'
      + '</div>'
      /* 二维码面板放在横幅外面：登录正常时点标题行那个【登录 / 换号】也能把它叫出来，
         以前它被埋在红横幅里，登录一正常就整块消失，用户想主动换号都没入口。 */
      + '<div class="qmbox" id="__scan_qrbox">'
      + '<div class="qr-frame"><img id="__scan_qrimg" alt="登录二维码"></div>'
      + '<div class="qr-tip"><div><b>手机闲鱼 → 左上角「扫一扫」→ 扫左边这张码</b></div>'
      + '<div>扫完手机会弹「确认登录」，点确认就行。这里会自动检测到，不用刷新页面。</div>'
      + '<div class="qr-st" id="__scan_qrstatus">正在生成二维码…</div>'
      + '<div class="qr-err" id="__scan_qrerr" style="display:none"></div>'
      + '<div class="qr-acts"><button class="qr-s" id="__scan_qrrefresh">换一张码</button>'
      + '<button class="qr-s" id="__scan_qrclose">取消</button>'
      /* 兜底入口：面板内二维码万一扫不动 / 生成失败，这里能直接改走
         「停监控 → 弹真浏览器窗口扫码 → 自动重启」的老流程。 */
      + '<button class="qr-s" id="__scan_qr_old" title="面板内二维码扫不动时用这个：会停一下监控，弹出真浏览器窗口让你扫码，登录完自动重启">二维码扫不动？用浏览器窗口登录</button></div></div>'
      + '</div>'
      /* 标题行：多加登录徽标和登录按钮后宽度变紧，允许换行（窄屏时按钮组自动落到第二行），
         别让 h2 和按钮被压成竖排文字。 */
      + '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">'
      + '<h2>扫货监控<span class="brand" id="__scan_brand" title="关于 闲鱼扫货监控"></span></h2>'
      + '<span id="__scan_count" style="font-size:13px;color:#8e8e93"></span>'
      /* 常驻登录状态 + 常驻登录入口：不管登录是否正常都显示在标题行，
         用户随时能看到"现在是谁登录着、还能撑多久"，也随时能点开扫码换号。 */
      + '<div class="lgn" id="__scan_lgn"><span class="dot"></span><span id="__scan_lgn_txt">登录状态读取中…</span></div>'
      + '<button class="lgn-btn" id="__scan_lgn_btn">登录 / 换号</button>'
      + '<button class="lgn-btn logout" id="__scan_logout_btn" title="退出闲鱼账号：只清本机登录凭证，监控自动待命">退出账号</button>'
      + '<div style="margin-left:auto;display:flex;gap:8px;align-items:center">'
      + '<div class="moremenu" id="__scan_morewrap">'
      + '<button class="btn" id="__scan_more" title="更多操作">⋯</button>'
      + '<div class="moremenu-pop" id="__scan_morepop">'
      + '<button class="btn" id="__scan_readall">全部标记看过</button>'
      + '<button class="btn" id="__scan_selfcheck" title="一键看程序现在是否正常（只读，不发搜索请求、不会扰动风控）">体检</button>'
      + '<button class="btn" id="__scan_clear">清空记录</button>'
      + '<button class="btn" id="__scan_reload">刷新</button>'
      + (STANDALONE ? '' : '<button class="btn" id="__scan_close">关闭</button>')
      + '</div></div>'
      /* 【启动待命 2026-11-04】程序启动后默认不发任何搜索请求，点这里才真正开始。
         文案与样式随 hold 状态在 loadHits() 里实时更新。 */
      + '<button class="btn on" id="__scan_hold" title="程序启动后默认待命：已还原登录态，但不会发任何搜索请求。点这里开始扫。">▶ 开始监控</button>'
      + '</div></div>'
      + '<div class="holdbar" id="__scan_holdbar"><span id="__scan_hold_txt"></span></div>'
      + '<div class="tabs"><div class="tab on" data-tab="list">命中商品</div><div class="tab" data-tab="filter">搜索设置</div></div>'
      + '<div id="__scan_listbar" style="display:flex;align-items:center;gap:10px;margin:0 0 12px;flex-wrap:wrap">'
      + '<button class="btn" id="__scan_scope">显示全部</button>'
      + '<span class="twgrp" id="__scan_tw" title="只看这个时间窗口内发布的商品（按发布时间算）">'
      + TW_OPTS.map(function (h) {
          return '<button class="tw' + (h === state.timeWin ? ' on' : '') + '" data-h="' + h + '">' + twLabelOf(h) + '</button>';
        }).join('')
      + '</span>'
      + '</div>'
      + '<div style="font-size:12px;color:#8e8e93;margin-top:4px" id="__scan_sub"></div>'
      /* 【2026-11-05】时间钟（当前时间 / 上次刷新 / 距下次刷新倒计时）上次布局优化
         被挪到了页面最底部页脚，命中列表有上千条、滚动高度几万像素，用户根本滚不到，
         会以为"倒计时扫货没了"。现在放回列表上方，做成浅灰胶囊，一眼就能看到。 */
      + '<div id="__scan_foot" style="font-size:12px;color:#6e6e73;margin:10px 0 12px;padding:9px 12px;background:rgba(118,118,128,.10);border-radius:10px;text-align:left">'
      + '<span id="__scan_clock" style="font-variant-numeric:tabular-nums">时间钟加载中…</span>'
      + '</div>'
      + '<div id="__scan_undo" style="display:none;margin-top:7px;font-size:12px;background:rgba(52,199,89,.10);border:1px solid rgba(52,199,89,.35);color:#1d7a34;border-radius:6px;padding:6px 10px">'
      + '<span id="__scan_undo_txt"></span>'
      + '<span id="__scan_undo_btn" style="color:#007aff;font-weight:600;cursor:pointer;margin-left:10px;text-decoration:underline">撤销</span>'
      + '</div>'
      + '<div id="__scan_view"></div>'
      + '</div>'
      + '<div class="toast" id="__scan_toast"></div>';
    document.body.appendChild(el);
    /* 独立模式没有「关闭」按钮（DOM 里根本没这个节点），必须判空，
       否则 querySelector 返回 null，赋值 onclick 直接抛错，整个面板初始化就挂了。 */
    var btnClose = el.querySelector('#__scan_close');
    if (btnClose) btnClose.onclick = closePanel;
    /* 【扫码登录（面板内直接扫）】
       点一下 → 后台无头打开 passport 登录页 → 把二维码 canvas 截图当 PNG 塞进 <img>。
       手机扫完 → 每 2.5s 轮询 /__scan/qrstatus，一旦 unb 出现就：
         monitor 把新 cookie 写进 cookies.json + addCookies 到正在跑的浏览器 → 立刻恢复，不重启。
       轮询有上限（约 3 分钟）；超时就提示换一张码或改用浏览器窗口登录。 */
    var qrTimer = null, qrTries = 0, qrBlobUrl = null;
    function qrRevokeBlob() {
      if (qrBlobUrl) {
        try { URL.revokeObjectURL(qrBlobUrl); } catch (e) {}
        qrBlobUrl = null;
      }
    }
    function qrStop() { if (qrTimer) { clearInterval(qrTimer); qrTimer = null; } }
    function qrShow(on) {
      var box = document.getElementById('__scan_qrbox');
      if (box) box.className = 'qmbox' + (on ? ' on' : '');
    }
    function qrErr(msg) {
      var e = document.getElementById('__scan_qrerr');
      if (!e) return;
      if (msg) { e.style.display = 'block'; e.textContent = msg; }
      else { e.style.display = 'none'; e.textContent = ''; }
    }
    function qrSetStatus(t) {
      var s = document.getElementById('__scan_qrstatus');
      if (s) s.textContent = t;
    }
    function qrLoad(forceNew) {
      qrErr('');
      var img = document.getElementById('__scan_qrimg');
      qrSetStatus('正在生成二维码…');
      if (img) img.removeAttribute('src');
      /* new=1 才强制重出码。不加的话服务端 90 秒内会复用同一张（避免并发重载打架），
         用户点「换一张码」就没反应。 */
      fetch('/__scan/qr?' + (forceNew ? 'new=1&' : '') + 't=' + Date.now()).then(function (r) {
        var ct = (r.headers.get('content-type') || '');
        if (ct.indexOf('image/') === 0) return r.blob();
        return r.json().then(function (j) {
          if (j && j.logged) { qrDone('已经是登录态，无需扫码。'); return null; }
          throw new Error((j && j.error) || '二维码生成失败');
        });
      }).then(function (blob) {
        if (!blob) return;
        qrRevokeBlob();
        qrBlobUrl = URL.createObjectURL(blob);
        if (img) img.src = qrBlobUrl;
        qrSetStatus('二维码已生成，用手机闲鱼扫一下（这页会自动检测）');
        qrWait();
      }).catch(function (e) {
        qrSetStatus('二维码没出来');
        qrErr(String((e && e.message) || e) + '。可以点「换一张码」重试，或改用「用浏览器窗口登录」。');
      });
    }
    function qrWait() {
      qrStop(); qrTries = 0;
      qrTimer = setInterval(function () {
        qrTries++;
        if (qrTries > 72) {                    /* 72 × 2.5s ≈ 3 分钟 */
          qrStop();
          qrSetStatus('二维码已等待 3 分钟，可能过期了。');
          qrErr('点「换一张码」重新生成，或改用「用浏览器窗口登录」。');
          return;
        }
        fetch('/__scan/qrstatus?t=' + Date.now()).then(function (r) { return r.json(); }).then(function (j) {
          /* 【修 BUG-K 的前端配合】服务端现在分别给 sessLogged（本扫码会话）和
             mainLogged（主监控 cookie 登录态）。只有 sessLogged 才代表"这次扫码成功"，
             mainLogged 只说明后台本来就没掉线 —— 两者混用会让用户以为扫了码其实没生效，
             也可能在后台早已登录时一直提示"等待扫码"。 */
          if (j && j.sessLogged) { qrDone('扫码成功，已恢复登录（' + (j.injected || 0) + ' 条 cookie 已注入，监控没停）。'); return; }
          if (j && j.mainLogged && !j.sessLogged) {
            qrSetStatus('后台监控当前登录态正常；如仍要换账号，请继续扫码…');
            qrErr('');
          }
          if (j && j.err) { qrErr(String(j.err)); }
          if (j && j.age) qrSetStatus('等待扫码…（已等待 ' + j.age + ' 秒）');
        }).catch(function () { /* 瞬断忽略，下一轮再试 */ });
      }, 2500);
    }
    function qrDone(msg) {
      qrStop();
      qrRevokeBlob();
      qrShow(false);
      qrSetStatus('');
      qrErr('');
      toast(msg || '已登录');
      setTimeout(function () { loadHits(); }, 1200);
    }
    /* 收起二维码 + 通知服务端关掉后台登录页（不关会一直占着一个浏览器进程） */
    function qrClose() {
      qrStop(); qrRevokeBlob(); qrShow(false);
      fetch('/__scan/qrclose', { method: 'POST' }).catch(function () {});
    }
    var btnRelogin = el.querySelector('#__scan_relogin');
    if (btnRelogin) btnRelogin.onclick = function () {
      qrShow(true);
      qrLoad();
    };
    /* 标题行那个常驻的【登录 / 换号】：登录正常时也能主动换号。
       以前二维码弹层只挂在失效横幅里，登录一正常整块消失，想换号没入口。 */
    var btnLgn = el.querySelector('#__scan_lgn_btn');
    if (btnLgn) btnLgn.onclick = function () {
      var box = document.getElementById('__scan_qrbox');
      if (box && box.className.indexOf('on') >= 0) { qrClose(); return; }
      qrShow(true);
      qrLoad(true);          /* 主动换号必须出新码，不能复用上一张 */
    };
    /* 【退出闲鱼账号 2026-11-09】纯本机动作，二次确认后 POST /__scan/logout，
       服务端清凭证 + 自动待命；成功后刷徽标显示「未登录」。 */
    var btnLogout = el.querySelector('#__scan_logout_btn');
    if (btnLogout) btnLogout.onclick = function () {
      var btn = this;
      if (!confirm('退出闲鱼账号？\n\n· 只清这台电脑上保存的登录凭证（data\\cookies.json）\n· 监控自动进入「待命」，不再发搜索请求\n· 手机闲鱼 / 网页上的登录不受影响\n· 已有命中商品、屏蔽名单、推送配置全部保留\n· 之后点「登录 / 换号」重新扫码即可恢复\n\n确定退出吗？')) return;
      btn.disabled = true;
      var old = btn.textContent;
      btn.textContent = '正在退出…';
      fetch('/__scan/logout', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (j) {
        btn.disabled = false;
        btn.textContent = old;
        if (j && j.ok) {
          toast('已退出，监控进入待命');
          setTimeout(function () { loadHits(); }, 800);
        } else {
          toast('退出失败：' + ((j && j.error) || '未知错误'));
        }
      }).catch(function (e) {
        btn.disabled = false;
        btn.textContent = old;
        toast('退出失败：' + e.message);
      });
    };
    var btnQrRefresh = el.querySelector('#__scan_qrrefresh');
    if (btnQrRefresh) btnQrRefresh.onclick = function () { qrLoad(true); };
    var btnQrClose = el.querySelector('#__scan_qrclose');
    if (btnQrClose) btnQrClose.onclick = function () { qrClose(); };
    /* 【用浏览器窗口登录】—— 老流程，原样保留：
       服务端 /__scan/relogin 先回执、再自己退出，然后拉起 3-重新登录并恢复.cmd。 */
    function reloginViaWindow(btn) {
      var oldTxt = btn.textContent;
      if (!confirm('会用浏览器窗口登录（老办法）：\n\n· 监控会先停止\n· 弹出一个浏览器窗口让你扫码\n· 登录完成后自动重启监控\n\n确定继续吗？')) return;
      btn.disabled = true;
      btn.textContent = '正在停止监控…';
      fetch('/__scan/relogin', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (j) {
        if (j && j.ok) {
          btn.textContent = '监控已停止，请在新的浏览器窗口里扫码登录';
          toast('登录窗口即将弹出 —— 扫码完成后不用管，监控会自动重启');
        } else {
          btn.disabled = false;
          btn.textContent = oldTxt;
          toast('启动失败：' + JSON.stringify(j) + '，请手动双击 0-首次扫码登录.cmd');
        }
      }).catch(function () {
        /* 监控已经退出、连接被断，这是预期路径，不是错误 */
        btn.textContent = '监控已停止，请在新的浏览器窗口里扫码登录';
      });
    }
    var btnReloginOld = el.querySelector('#__scan_relogin_old');
    if (btnReloginOld) btnReloginOld.onclick = function () { reloginViaWindow(this); };
    /* 二维码弹层里的同款兜底按钮 */
    var btnQrOld = el.querySelector('#__scan_qr_old');
    if (btnQrOld) btnQrOld.onclick = function () { reloginViaWindow(this); };
    /* 【时间档位】六选一，点了立刻重渲染；和"只看没看过的/最近看过/全部"叠着用。
       用事件委托而不是逐个绑：按钮是上面 innerHTML 拼出来的，重渲染时不重建监听。 */
    var twBox = document.getElementById('__scan_tw');
    if (twBox) twBox.onclick = function (ev) {
      var b = ev.target;
      while (b && b !== twBox && b.tagName !== 'BUTTON') b = b.parentNode;
      if (!b || b === twBox) return;
      var h = parseInt(b.getAttribute('data-h'), 10);
      if (!isFinite(h) || h < 0) return;
      state.timeWin = h;
      try { window.localStorage.setItem(TW_KEY, String(h)); } catch (e) { }
      /* 同步给后端：选了 1/3/6/12/24 小时时，开机/断档单轮自动补齐该时间窗（硬封顶 4 页）；选全部(0)时不自动多翻 */
      try {
        fetch('/__scan/config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ viewWindowHours: h })
        }).catch(function () { });
      } catch (e) { }
      var kids = twBox.getElementsByTagName('button');
      for (var i = 0; i < kids.length; i++) {
        var kh = parseInt(kids[i].getAttribute('data-h'), 10);
        kids[i].className = 'tw' + (kh === state.timeWin ? ' on' : '');
      }
      hideUndo();
      loadHits();
    };
    el.querySelector('#__scan_scope').onclick = function () {
      /* 三档切换：没看过的 → 最近看过 → 全部 → 没看过的 */
      state.scopeMode = state.scopeMode === 'unread' ? 'recent' : (state.scopeMode === 'recent' ? 'all' : 'unread');
      hideUndo();
      loadHits();
    };
    el.querySelector('#__scan_clear').onclick = function () {
      if (!confirm('确定清空命中记录？\n（登录状态和筛选设置不受影响；清空后会重新拉一遍当前在售，\n只有之后新发布的商品才算新命中）')) return;
      this.textContent = '清空中…';
      var btn = this;
      /* 【与服务端同步】/__scan/clear 现在要求 body 带 confirm:"CLEAR-HITS"，
         并且服务端会先把 hits.json 复制成 hits.before-clear-<时间戳>.json 再清，
         清错了能从 data 目录捞回来。 */
      fetch('/__scan/clear', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({ confirm:'CLEAR-HITS' }) })
        .then(function(r){ return r.json(); })
        .then(function(d){
          if (d && d.ok === false) { toast('清空失败：' + (d.error || '未知原因')); return; }
          toast('已清空 ' + (d.cleared || 0) + ' 条（已留快照可恢复），正在重新收录当前在售…');
          setTimeout(loadHits, 9000); setTimeout(loadHits, 16000);
        })
        .catch(function(e){ toast('失败:'+e.message); })
        .then(function(){ btn.textContent = '清空记录'; });
    };
    /* 【体检 2026-10-29】一键看程序现在是否正常。
       它和「诊查类」操作的根本区别：那些都要真的连发搜索请求（十几秒、还会扰动风控），
       体检只读内存里已有的状态 + data 目录里的文件，毫秒级返回、零副作用。
       用户平时想知道"是不是坏了""要不要重新登录"时点这个，而不是点对照。 */
    el.querySelector('#__scan_selfcheck').onclick = function () {
      var btn = this;
      btn.textContent = '体检中…';
      fetch('/__scan/selfcheck?t=' + Date.now(), { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          btn.textContent = '体检';
          if (!d.ok) { toast('体检失败：' + (d.error || '')); return; }
          var RK = { ok: ['rgba(52,199,89,.08)', '#1d7a34', '✓'], warn: ['rgba(255,149,0,.08)', '#a05f00', '!'], bad: ['rgba(255,59,48,.08)', '#c3241b', '✕'] };
          var head = RK[d.rank] || RK.ok;
          var upMin = Math.round((d.uptimeSec || 0) / 60);
          var html = '<div style="background:' + head[0] + ';border:1px solid ' + head[1] + '33;border-radius:10px;padding:12px 14px;margin-bottom:12px">'
            + '<div style="font-size:15px;font-weight:600;color:' + head[1] + '">' + head[2] + ' ' + esc(d.summary) + '</div>'
            + '<div style="font-size:12px;color:#8e8e93;margin-top:4px">'
            + '已运行 ' + (upMin >= 60 ? (Math.floor(upMin / 60) + ' 小时 ' + (upMin % 60) + ' 分') : (upMin + ' 分钟'))
            + ' · 第 ' + (d.roundNo || 0) + ' 轮 · 检查时间 ' + esc(String(d.at || '').replace('T', ' ').slice(0, 19))
            + '</div></div>';
          html += '<table style="width:100%;border-collapse:collapse;font-size:12px">';
          (d.items || []).forEach(function (x) {
            var c = RK[x.rank] || RK.ok;
            html += '<tr>'
              + '<td style="padding:7px 6px;border-top:1px solid #d1d1d6;white-space:nowrap;color:' + c[1] + ';font-weight:600;width:1%">' + c[2] + '</td>'
              + '<td style="padding:7px 6px;border-top:1px solid #d1d1d6;white-space:nowrap;font-weight:600">' + esc(x.label) + '</td>'
              + '<td style="padding:7px 6px;border-top:1px solid #d1d1d6;color:#3a3a3c">' + esc(x.detail || '')
              + (x.hint ? '<div style="color:#30b0c7;margin-top:3px">→ ' + esc(x.hint) + '</div>' : '')
              + '</td></tr>';
          });
          html += '</table>';
          html += '<div style="font-size:12px;color:#8e8e93;margin-top:12px;line-height:1.8">'
            + '这项检查<b>不会</b>发任何搜索请求，也不会改数据，可以随时点。<br>'
            + '如果某项标黄/标红又不知道怎么处理，把这个结果截图发出来即可。<br>'
            + '详细排查步骤见程序目录里的 <code>docs\\维护手册.md</code>。</div>';
          var v = document.getElementById('__scan_view');
          if (v) v.innerHTML = html;
          toast(d.rank === 'bad' ? '体检发现需要处理的问题' : (d.rank === 'warn' ? '体检完成，有几项要留意' : '体检完成，一切正常'));
        })
        .catch(function (e) { btn.textContent = '体检'; toast('体检失败：' + e.message + '（监控进程可能没在运行）'); });
    };
    el.querySelector('#__scan_readall').onclick = function () {
      fetch('/__scan/read', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ all:true }) })
        .then(function(){ toast('已全部标记为看过'); loadHits(); })
        .catch(function(e){ toast('失败:'+e.message); });
    };
    el.querySelector('#__scan_reload').onclick = function () { state.tab === 'list' ? loadHits() : openFilter(); };
    /* 【启动待命 2026-11-04】一个按钮两种状态：待命中→开始；扫描中→暂停。
       暂停不关浏览器、不退出进程，只是不再发请求，所以随时能无缝继续。 */
    el.querySelector('#__scan_hold').onclick = function () {
      var btn = this;
      var want = (btn.getAttribute('data-hold') === '1');  /* 当前是不是待命中 → 点了就是开始 */
      var url = want ? '/__scan/resume' : '/__scan/hold';
      btn.disabled = true;
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          btn.disabled = false;
          if (d && d.ok) {
            /* 连点保护：刚扫过就点开始，服务端会顺延，这里把还要等多久告诉用户 */
            if (want) {
              var wsec = Number((d && d.waitSec) || 0);
              toast(wsec > 0 ? ('已开始监控 · 刚扫过一轮，' + wsec + ' 秒后才跑第一轮') : '已开始监控');
            } else { toast('已暂停扫描'); }
            loadHits();
          }
          else { toast('操作失败：' + ((d && d.error) || '未知原因')); }
        })
        .catch(function (e) { btn.disabled = false; toast('操作失败：' + e.message + '（监控进程可能没在运行）'); });
    };
    el.querySelectorAll('.tab').forEach(function (t) {
      t.onclick = function () { state.tab = t.getAttribute('data-tab'); switchTab(); };
    });
    /* 「⋯」更多菜单：点开 / 点外面收起 / 点菜单项后收起 */
    var moreWrap = el.querySelector('#__scan_morewrap');
    var moreBtn = el.querySelector('#__scan_more');
    if (moreWrap && moreBtn) {
      moreBtn.onclick = function (e) {
        e.stopPropagation();
        moreWrap.className = moreWrap.className.indexOf('open') >= 0 ? 'moremenu' : 'moremenu open';
      };
      var morePop = el.querySelector('#__scan_morepop');
      if (morePop) morePop.addEventListener('click', function () { setTimeout(function () { moreWrap.className = 'moremenu'; }, 0); });
      document.addEventListener('mousedown', function (e) {
        if (moreWrap.className.indexOf('open') < 0) return;
        var t = e.target;
        while (t && t !== moreWrap) t = t.parentNode;
        if (t !== moreWrap) moreWrap.className = 'moremenu';
      });
    }
    return el;
  }
  function switchTab() {
    var el = document.getElementById(PANEL_ID);
    el.querySelectorAll('.tab').forEach(function (t) { t.className = 'tab' + (t.getAttribute('data-tab') === state.tab ? ' on' : ''); });
    var lb = document.getElementById('__scan_listbar');
    if (lb) lb.style.display = (state.tab === 'list') ? 'flex' : 'none';
    var ft = document.getElementById('__scan_foot');
    if (ft) ft.style.display = (state.tab === 'list') ? 'block' : 'none';
    if (state.tab === 'list') loadHits(); else openFilter();
  }
  /* 登录横幅开关与文案。
     data 来自 /__scan/hits.json 的 fresh：
       loginBad   —— 服务端已明确判定登录失效（unb 缺失 或 havana 会话标记 <2）
       loginUnb   —— 当前 unb 的值，null = 没有
       loginStrong—— havana 会话标记命中数（满分 5）
     判断只用这三个字段，不去解析 note/degradedWhy 的字符串 ——
     文案一改横幅就失灵，这是不能接受的耦合。
     同时兼容旧服务端（没有 loginBad 字段时退回用 loginUnb 推断）。 */
  function updateLoginBar(fx) {
    var bar = document.getElementById('__scan_loginbar');
    if (!bar) return;
    fx = fx || {};
    var bad;
    if (typeof fx.loginBad === 'boolean') bad = fx.loginBad;
    else bad = !fx.loginUnb;                      /* 旧服务端的兜底判断 */
    if (!bad) { bar.style.display = 'none'; return; }
    var txt = document.getElementById('__scan_loginbar_txt');
    if (txt) {
      var detail = [];
      /* 【2026-11-04】原来看的是 "havana 会话标记 <2"，那也是错的判据 ——
         这个账号根本没有 havana 系 cookie，真凭证是 sgcookie + tfstk。
         现在服务端会把缺什么直接写在 loginWhy 里，这里照抄即可，不再自己猜。 */
      if (fx.loginWhy) detail.push('<b>' + esc(String(fx.loginWhy)) + '</b>');
      else if (!fx.loginUnb) detail.push('登录身份 cookie（<b>unb</b>）已丢失');
      if (fx.newestAgoMinutes != null) detail.push('现在接口能拿到的最新一条是 <b>' + minsText(fx.newestAgoMinutes) + '</b>');
      txt.innerHTML = (detail.length ? detail.join('，') + '。' : '')
        + '闲鱼现在把本程序当成了<b>游客</b>，只会返回几小时前的旧货源 —— 列表里这些是历史记录，<b>不会再有新货进来</b>。'
        + '重新扫码登录一次即可恢复。';
    }
    bar.style.display = 'block';
  }

  /* ---------- 常驻登录状态（标题行那个小圆点徽标）----------
     数据来自服务端每轮体检写的 fresh.login（昵称 / unb 剩几天 / 签名 token 剩几小时）。
     三档：
       绿 ok   —— 已登录，且 unb 还剩 1 天以上
       黄 warn —— 已登录，但 unb 或 _m_h5_tk 快到期了（< 1 天）
       红 bad —— 已失效（loginBad=true），必须重新登录
     ★ 这个徽标和下面的红色横幅是"两个层级"：
       徽标始终在（随时知道状态），横幅只在失效时弹（必须动手）。 */
  function updateLoginBadge(fx) {
    var box = document.getElementById('__scan_lgn');
    var txt = document.getElementById('__scan_lgn_txt');
    var btn = document.getElementById('__scan_lgn_btn');
    if (!box || !txt) return;
    fx = fx || {};
    var lg = fx.login || {};
    var bad = (typeof fx.loginBad === 'boolean') ? fx.loginBad : !fx.loginUnb;
    /* 【2026-11-04】warn 档：登录凭证齐全、只是会话级 cookie 暂时没回来（刚开浏览器常见）。
       这种情况服务端 loginLevel==='warn'，以前面板会直接显示成 ok，看不出区别。 */
    var lvl = String(fx.loginLevel || '');
    var softWarn = (!bad && lvl === 'warn');
    var parts = [];
    /* 昵称来自 cookie 里的 loginId，理论上是 t**9 这种，但一律转义后再拼 HTML */
    var nick = lg.nick ? esc(String(lg.nick)) : '';

    if (bad) {
      box.className = 'lgn bad';
      parts.push('未登录');
      if (nick) parts.push('(' + nick + ' 已掉线)');
      else parts.push('(' + (fx.loginUnb ? '会话不完整' : '没有登录身份') + ')');
      if (btn) { btn.className = 'lgn-btn bad'; btn.textContent = '重新扫码登录'; }
    } else {
      var unbDays = (typeof lg.unbDays === 'number') ? lg.unbDays : null;
      var tkH = (typeof lg.tokenHours === 'number') ? lg.tokenHours : null;
      /* 【2026-11-04】不再用 token(<2h) 触发黄灯：_m_h5_tk 每轮自动续期、寿命只有几十分钟，
         拿它当"快过期"的依据会让徽标常年发黄、按钮常年写"登录快过期，换一个"，
         反而诱导用户去重扫（重扫更容易被平台盯上）。token 只放 tooltip。 */
      var near = (unbDays != null && unbDays < 1) || softWarn;
      box.className = 'lgn ' + (near ? 'warn' : 'ok');
      parts.push(nick ? nick : '已登录');
      parts.push('<span class="sep">·</span>');
      parts.push('unb ' + (unbDays == null ? '会话级' : (unbDays >= 1 ? (unbDays + ' 天') : (Math.round(unbDays * 24) + ' 小时'))));
      if (tkH != null) {
        parts.push('<span class="sep">·</span>');
        parts.push('token ' + (tkH >= 1 ? (tkH + ' 小时') : (Math.round(tkH * 60) + ' 分')));
      }
      if (btn) {
        btn.className = 'lgn-btn';
        btn.textContent = softWarn ? '会话补全中…' : (near ? '登录快过期，换一个' : '登录 / 换号');
      }
    }
    txt.innerHTML = parts.join(' ');
    /* 到期时间作为 tooltip 兜底，鼠标停一下能看到完整信息 */
    var tips = [];
    if (lg.at) tips.push('更新时间：' + String(lg.at).replace('T', ' ').slice(0, 19));
    /* 【2026-11-04】havana 系 cookie 这个账号根本不存在，别显示它。真凭证是 sgcookie / tfstk */
    if (lg.tokenHours != null) tips.push('签名 token（_m_h5_tk）还剩 ' + (lg.tokenHours >= 1 ? (lg.tokenHours + ' 小时') : (Math.round(lg.tokenHours * 60) + ' 分')) + '（每轮自动续期，短属正常）');
    if (lg.unbDays != null) tips.push('登录身份 cookie（unb）还剩 ' + (lg.unbDays >= 1 ? (lg.unbDays + ' 天') : (Math.round(lg.unbDays * 24) + ' 小时')));
    if (lg.sgcookieDays != null) tips.push('sgcookie（登录主凭证）还剩 ' + lg.sgcookieDays + ' 天');
    else tips.push('sgcookie（登录主凭证）不在 —— 会被当游客，只能拿到旧货');
    if (lg.tfstkDays != null) tips.push('tfstk（风控令牌）还剩 ' + lg.tfstkDays + ' 天');
    if (lg.sessionCookies != null) tips.push('会话级 cookie 现有 ' + lg.sessionCookies + ' 条');
    if (lg.total) tips.push('浏览器里共 ' + lg.total + ' 条 cookie（其中 ' + (lg.sessionCookies || 0) + ' 条是会话级）');
    box.title = tips.join('\n');
  }


  function openPanel() {
    var el = buildPanel(); el.style.display = 'block'; setActive(true);
    if (!state.catalog) fetch('/__scan/catalog').then(function (r) { return r.json(); }).then(function (d) { state.catalog = d; if (state.tab === 'filter') openFilter(); });
    if (state.tab === 'list') loadHits(); else openFilter();
  }
  function closePanel() { var el = document.getElementById(PANEL_ID); if (el) el.style.display = 'none'; setActive(false); }


  /* ---------- 侧边栏项 ---------- */
  var ourBtn = null;
  function buildNavItem() {
    var nav = getNav(); if (!nav) return false;
    if (nav.querySelector('[data-scan-nav]')) { ourBtn = nav.querySelector('[data-scan-nav]'); return true; }
    var ref = nav.querySelector('button'); if (!ref) return false;
    var btn = ref.cloneNode(true);
    btn.setAttribute('data-scan-nav', '1');
    btn.setAttribute('aria-label', NAV_LABEL); btn.setAttribute('title', NAV_LABEL);
    btn.removeAttribute('aria-current');
    var collapsed = isCollapsed();
    btn.className = 'group relative flex h-11 w-full items-center rounded-xl transition-colors ' + (collapsed ? 'justify-center' : 'gap-3 px-3.5') + ' text-slate-500 hover:bg-slate-100 hover:text-slate-900';
    var spans = btn.querySelectorAll('span');
    if (spans[0]) spans[0].innerHTML = ICON;
    if (spans[1]) spans[1].textContent = NAV_LABEL;
    for (var i = 2; i < spans.length; i++) spans[i].remove();
    btn.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      var el = document.getElementById(PANEL_ID);
      if (el && el.style.display === 'block') closePanel(); else openPanel();
    });
    nav.appendChild(btn); ourBtn = btn; return true;
  }
  function setActive(on) {
    if (!ourBtn) return;
    var collapsed = isCollapsed();
    var cls = 'group relative flex h-11 w-full items-center rounded-xl transition-colors ' + (collapsed ? 'justify-center' : 'gap-3 px-3.5') + ' '
      + (on ? 'bg-brand text-white shadow-brand-active' : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900');
    if (ourBtn.getAttribute('data-cls') === cls) return;
    ourBtn.setAttribute('data-cls', cls); ourBtn.className = cls;
    var s = ourBtn.querySelectorAll('span');
    if (s[0]) { var svg = s[0].querySelector('svg'); if (svg) svg.setAttribute('class', 'h-[19px] w-[19px] ' + (on ? 'text-white' : 'text-slate-400')); }
  }
  function syncCollapsed() { if (!ourBtn) return; var el = document.getElementById(PANEL_ID); setActive(!!(el && el.style.display === 'block')); }

  var tries = 0;
  function boot() { tries++; if (buildNavItem()) { syncCollapsed(); return true; } if (tries < 120) setTimeout(boot, 500); return false; }

  /* 独立模式启动：不需要侧边栏，直接把面板铺满整页。
     #__scan_panel 的 CSS 是 position:fixed;inset:0，本来就占满视口，
     所以这里只要 buildPanel() + display:block 就等于"独立页面"。
     顺手把 index.html 的加载占位（#boot）删掉，否则它会盖在面板上面。 */
  function startStandalone() {
    var b = document.getElementById('boot');
    if (b) b.parentNode.removeChild(b);
    openPanel();
  }

  function start() {
    if (STANDALONE) { startStandalone(); return; }
    boot();
    var pending = false;
    var obs = new MutationObserver(function () {
      if (pending) return; pending = true;
      requestAnimationFrame(function () {
        pending = false;
        if (!getNav()) return;
        if (!document.querySelector('[data-scan-nav]')) buildNavItem();
        syncCollapsed();
      });
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
