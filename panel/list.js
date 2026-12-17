/* 闲鱼扫货监控 · 命中列表、撤销条与关于弹窗模块（从 panel/inject.js 纯搬家拆出） */
(function (root) {
  var ns = root.__SCAN_PANEL = root.__SCAN_PANEL || {};

  ns.createList = function createList(deps) {
    var state = deps.state;
    var PANEL_ID = deps.PANEL_ID;
    var TW_KEY = deps.TW_KEY;
    var TW_OPTS = deps.TW_OPTS;
    var clockState = deps.clockState;
    var esc = deps.esc;
    var safeHttpUrl = deps.safeHttpUrl || function (u) { return /^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : '#'; };
    var fmt = deps.fmt;
    var agoText = deps.agoText;
    var parsePublishAt = deps.parsePublishAt;
    var publishMsOf = deps.publishMsOf;
    var minsText = deps.minsText;
    var hmsText = deps.hmsText;
    var twLabelOf = deps.twLabelOf;
    var readAtOf = deps.readAtOf;
    var toast = deps.toast;
    var startClock = deps.startClock;
    var updateLoginBar = deps.updateLoginBar;
    var updateLoginBadge = deps.updateLoginBadge;
    var openFilter = deps.openFilter;
    var SB_OPEN_KEY = deps.SB_OPEN_KEY;
    var SB_SEEN_KEY = deps.SB_SEEN_KEY;
    var sbLSGet = deps.sbLSGet;
    var sbLSSet = deps.sbLSSet;
    var wireSellerBar = deps.wireSellerBar;
    var wireLookBtns = deps.wireLookBtns;

  /* ---------- 命中列表 ---------- */
  var RECENT_LIMIT = 50;
  var scopeLabel = function (all, unread, readed) {
    if (state.scopeMode === 'unread') return '没看过的 (' + unread.length + ')';
    if (state.scopeMode === 'recent') return '最近看过 (' + readed.length + ')';
    return '显示全部 (' + all.length + ')';
  };
  /* 误点保护：标记看过之后给 8 秒撤销窗口 */
  var undoState = null;
  function showUndo(item) {
    var bar = document.getElementById('__scan_undo');
    var txt = document.getElementById('__scan_undo_txt');
    var btn = document.getElementById('__scan_undo_btn');
    if (!bar || !txt || !btn) return;
    undoState = { itemId: item.itemId, at: Date.now() };
    txt.textContent = '已移除：' + String(item.title || '').slice(0, 22) + '…（8 秒内可撤销）';
    bar.style.display = 'block';
    if (bar.__tm) clearTimeout(bar.__tm);
    bar.__tm = setTimeout(function () { hideUndo(); }, 8000);
    btn.onclick = function () {
      var st = undoState; hideUndo();
      if (!st) return;
      fetch('/__scan/unhide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemId: st.itemId }) })
        .then(function (r) { return r.json(); })
        .then(function (j) { toast(j && j.ok ? '已恢复到列表' : '恢复失败'); loadHits(); })
        .catch(function (e) { toast('恢复失败：' + e.message); });
    };
  }
  function hideUndo() {
    var bar = document.getElementById('__scan_undo');
    if (bar) { bar.style.display = 'none'; if (bar.__tm) clearTimeout(bar.__tm); }
    undoState = null;
  }
  /* ---------- 关于（署名 / 版本 / 协议 / 免责） ----------
     数据来源：/__scan/hits.json 返回的 about 字段（monitor.cjs 里写死的版本与作者常量）。
     取不到时给空字符串兜底，弹窗照常能开，不因为缺字段就报错。 */
  var aboutInfo = null;
  function showAbout() {
    var host = document.getElementById(PANEL_ID); if (!host) return;
    if (host.querySelector(".about-mask")) return;
    var ab = aboutInfo || {};
    var m = document.createElement("div"); m.className = "about-mask";
    m.innerHTML = '<div class="about">'
      + '<h3>闲鱼扫货监控</h3>'
      + '<div class="ver">' + esc("v" + (ab.version || "-") + (ab.builtAt ? " · 构建于 " + fmt(ab.builtAt) : "")) + '</div>'
      + '<div class="arow"><div class="ak">作者</div><div class="av">' + esc(ab.author || "-") + '</div></div>'
      + '<div class="arow"><div class="ak">说明</div><div class="av">只读闲鱼公开在售信息，用于个人选品比价；已内置限速，不代替你下单、不操作你的账号。</div></div>'
      + '<div class="arow"><div class="ak">协议</div><div class="av">MIT License（保留版权与作者署名）</div></div>'
      + '<div class="note">本程序与闲鱼官方无关。请遵守平台使用规则，账号使用风险自负。</div>'
      + '<div style="margin-top:16px;text-align:right"><button class="btn p" data-about-close>知道了</button></div>'
      + '</div>';
    host.appendChild(m);
    var closeBtn = m.querySelector("[data-about-close]");
    if (closeBtn) closeBtn.onclick = function () { m.remove(); };
    m.onclick = function (e) { if (e.target === m) m.remove(); };
  }

  function loadHits() {
    state.sbManageOpen = false;   /* 主动重绘列表 = 退出「解除屏蔽名单」子页面 */
    var v = document.getElementById('__scan_view'); if (!v) return;
    v.innerHTML = '<div style="color:#8e8e93;font-size:13px;padding:20px 0">加载中...</div>';
    fetch('/__scan/hits.json?t=' + Date.now()).then(function (r) { return r.json(); }).then(function (d) {
      var all = (d && d.items) || [];
      /* 「标记看过」= hidden，直接从列表里拿掉（点开链接只置灰 read，不 hidden）。 */
      all = all.filter(function (x) { return !x.hidden; });
      /* 【时间档位】按发布时间过滤，timeWin=0 表示不限。
         拿不到 publishAt 的记录不猜（宁可漏掉也不乱显示），和「新」标签用同一个口径 parsePublishAt。 */
      if (state.timeWin > 0) {
        var cutTw = Date.now() - state.timeWin * 3600000;
        all = all.filter(function (x) { var t = parsePublishAt(x.publishAt); return isFinite(t) && t >= cutTw; });
      }
      var unread = all.filter(function (x) { return !x.read; });
      var readed = all.filter(function (x) { return !!x.read; })
        .sort(function (a, b) { return readAtOf(b) - readAtOf(a); });
      /* 【原地置灰】点开只置灰、不重排：默认「全部」视图保持采集顺序，已读的原地变灰；
         「没看过」只列未读，「最近看过」按已读时间倒序（这两个视图才需要重排）。 */
      var items = state.scopeMode === 'unread' ? unread : (state.scopeMode === 'recent' ? readed.slice(0, RECENT_LIMIT) : all);
      var scopeBtn = document.getElementById('__scan_scope');
      if (scopeBtn) scopeBtn.textContent = scopeLabel(all, unread, readed);
      /* 计数行：开了「最近24小时」就在后面缀一个说明，避免用户以为总数变了 */
      var cntTxt = state.scopeMode === 'unread'
        ? '没看过的 ' + unread.length + ' 条' + (readed.length ? '（看过 ' + readed.length + '）' : '')
        : state.scopeMode === 'recent'
          ? '最近看过的 ' + items.length + ' 条（共看过 ' + readed.length + ' 条）'
          : '全部 ' + all.length + ' 条（看过 ' + readed.length + ' 条）';
      if (state.timeWin > 0) cntTxt += ' · 只看最近' + twLabelOf(state.timeWin) + '发布的';
      document.getElementById('__scan_count').textContent = cntTxt;
      /* 【署名 2026-11-03】副标题左边的「v1.0.0 · by Wethon」，点一下开「关于」。
         放在这一句后面是因为它俩都在「一次渲染」的同一段里，不用另开请求。 */
      aboutInfo = (d && d.about) || aboutInfo;
      var brandEl = document.getElementById('__scan_brand');
      if (brandEl && aboutInfo) {
        brandEl.textContent = 'v' + (aboutInfo.version || '-') + ' · by ' + (aboutInfo.author || '-');
        brandEl.onclick = showAbout;
      }
      /* 【启动待命 2026-11-04】把 hold 状态渲染出来：按钮文案 + 顶部横幅 + 时间钟。
         用户最关心的是"它到底有没有在用我的账号翻页"，所以待命时把这句话写在最显眼处。 */
      var hold = (d && d.hold) || {};
      var holdOn = !!hold.on;
      var holdMin = (holdOn && hold.since) ? Math.max(0, Math.round((Date.now() - hold.since) / 60000)) : 0;
      var hb = document.getElementById('__scan_hold');
      if (hb) {
        hb.setAttribute('data-hold', holdOn ? '1' : '0');
        hb.textContent = holdOn ? '▶ 开始监控' : '⏸ 暂停扫描';   /* 待命中→邀请点开始；扫描中→点它暂停 */
        hb.className = 'btn' + (holdOn ? ' on' : '');
        hb.title = holdOn
          ? '点一下开始扫描（登录态已就绪，立刻生效）'
          : '点一下暂停：不发任何搜索请求，但程序仍在运行、登录态保持';
      }
      var hbar = document.getElementById('__scan_holdbar');
      var htxt = document.getElementById('__scan_hold_txt');
      if (hbar && htxt) {
        if (holdOn) {
          hbar.style.display = 'block';
          hbar.style.background = '';
          hbar.style.borderColor = '';
          htxt.innerHTML = '⏸ <b>待命中</b> · 浏览器和登录态已就绪，本次启动还<b>没有发出任何搜索请求</b>'
            + (holdMin ? '（已待命 ' + holdMin + ' 分钟）' : '')
            + '<button class="hb-btn" id="__scan_hold_go">▶ 现在开始监控</button>';
          var go = document.getElementById('__scan_hold_go');
          if (go) go.onclick = function () { document.getElementById('__scan_hold').onclick.call(document.getElementById('__scan_hold')); };
        } else if (hold.resumedAt) {
          hbar.style.display = 'block';
          hbar.style.background = 'rgba(52,199,89,.10)';
          hbar.style.borderColor = 'rgba(52,199,89,.32)';
          htxt.innerHTML = '▶ <b>正在扫描</b> · 本次启动已于 ' + hmsText(new Date(hold.resumedAt).toISOString()).hm + ' 开始，点右上角「⏸ 暂停扫描」可随时停下';
        } else {
          hbar.style.display = 'none';
        }
      }
      /* 远程停用公告：服务端在 hits.json 里回 remote（{status,title,detail,updatedAt}），
         down/notice 时弹红条，其余情况隐藏。 */
      var remote = (d && d.remote) || {};
      var rb = document.getElementById('__scan_remotebar');
      if (rb) {
        if (remote.status === 'down' || remote.status === 'notice') {
          rb.style.display = 'block';
          rb.className = 'remotebar' + (remote.status === 'down' ? ' bad' : '');
          var rt = document.getElementById('__scan_remote_title');
          var rx = document.getElementById('__scan_remote_txt');
          if (rt) rt.textContent = remote.status === 'down' ? '程序已暂停（开发者公告）' : (remote.title || '开发者公告');
          if (rx) rx.textContent = (remote.detail || '') + (remote.updatedAt ? ('（更新于 ' + remote.updatedAt + '）') : '');
        } else {
          rb.style.display = 'none';
        }
      }
      clockState.hold = holdOn;
      clockState.holdMin = holdMin;
      var sub = '更新于 ' + fmt(d.updatedAt) + ' · 每 ' + (d.interval || '-') + ' 秒扫一次';
      var fx = (d && d.fresh) || {};
      /* 给时间钟喂数据：上次刷新 / 距下次刷新 */
      clockState.last = isNaN(Date.parse(d.updatedAt)) ? new Date() : new Date(d.updatedAt);
      clockState.next = d.nextScanAt && !isNaN(Date.parse(d.nextScanAt)) ? new Date(d.nextScanAt) : null;
      startClock();
      /* 【两个口径必须分开显示】以前只有一个「接口最新一条」，那是「翻到的池子里最新」，
         里面混着被条件挡掉的 64G/128G、AirPods、iPad、游戏道具。
         用户看到「接口最新 12 分钟前」而商品列表停在 3 小时前，只会认为程序坏了。
         现在：接口最新（含被挡的） + 合格品最新（真正符合条件的那种货多久没上新）。 */
      if (fx.newestAgoMinutes != null) sub += ' · 接口最新一条：' + minsText(fx.newestAgoMinutes);
      /* 只在「本轮确实翻到过货、且一条都没过条件」时才敢说"全被挡掉了"。
         被限流 / 第 1 页就失败时 raw 为 0，那是错误，不能说成过滤结果 ——
         用户会去调筛选条件，方向完全反了。 */
      var hadPool = (fx.perTask || []).some(function (t) { return !t.error && t.raw > 0; });
      if (fx.passedNone && hadPool) {
        sub += ' · <span style="color:#ff3b30;font-weight:600">合格品一条都没有 —— 翻到的货全被条件挡掉了（不是接口没更新，看下面的过滤明细）</span>';
      } else if (fx.newestPassedAgoMinutes != null) {
        var passGap = (fx.newestAgoMinutes != null) ? (fx.newestPassedAgoMinutes - fx.newestAgoMinutes) : 0;
        sub += ' · <span style="color:' + (passGap >= 60 ? '#e58600' : '#34c759') + '">符合条件的货最新：' + minsText(fx.newestPassedAgoMinutes) + '</span>';
        if (passGap >= 60) sub += ' <span style="color:#8e8e93">（比池子里最新的旧 ' + Math.round(passGap / 60) + ' 小时 —— 这期间上新的都不符合条件）</span>';
      }
      /* 登录横幅：独立判断，不受 note 优先级影响。
         以前登录失效只体现在 sub 的一行小字里，而且会被"限流"等更高优先级挤掉，
         用户完全看不到 —— 现在提到最上面一条大横幅。 */
      updateLoginBar(fx);
      updateLoginBadge(fx);
      /* 接口通道是否健康（优先级最高）：限流 > token 过期 > 任务扫描失败 */
      var thr = fx.throttle || {};
      if (fx.throttled) sub += ' · <span style="color:#ff3b30;font-weight:600">⚠ 被平台限流（' + esc(thr.reason || '请求太频') + '）—— 已自动放慢扫描，稍后会自动恢复</span>';
      else if (fx.tokenAlert) sub += ' · <span style="color:#ff3b30;font-weight:600">⚠ 接口连续失败，签名 token 可能已过期 —— 请关闭本窗口，运行【0-首次扫码登录.cmd】重新扫码登录</span>';
      /* 【网络类错误分级 2026-11-04】单轮断网（合盖/切 WiFi/拔网线）走灰色软提示：
         它不是账号问题、不是程序坏了，几十秒后自己就好，挂红字只会让人以为出了大事。
         连续 2 轮断网时后端不再给 netSoft，这里自然退回下面的红字分支。 */
      else if (fx.netSoft && typeof fx.note === 'string' && fx.note.length) sub += ' · <span style="color:#8e8e93">' + esc(fx.note) + '</span>';
      else if (typeof fx.note === 'string' && fx.note.indexOf('扫描失败') >= 0) sub += ' · <span style="color:#ff3b30;font-weight:600">' + esc(fx.note) + '</span>';
      else if (fx.degraded) sub += ' · <span style="color:#ff3b30;font-weight:600">⚠ 疑似被风控降级 —— ' + esc(fx.degradedWhy || ('最新一条已是 ' + minsText(fx.newestAgoMinutes))) + '。请检查登录态</span>';
      else if (fx.newestAgoMinutes != null && fx.newestAgoMinutes >= 120 && !fx.loginBad)
        /* 注意 minsText() 本身已经返回"6 小时前"/"20 分钟前"，模板里不要再拼"前"字，
           否则会渲染成"最新一条本身是 6 小时前 前"（旧版就是这么显示的）。
           `&& !bad`：登录已失效时上面的大横幅已经解释了原因，
           这里再补一句"数据正常（非降级）"就是自相矛盾（实测截图里真的同时出现过）。 */
        /* 【2026-11-04】门槛从 300 分钟降到 120 分钟，和服务端「抓到的是旧数据」告警保持一致。
           且不再一口咬定"数据正常" —— 超过 2 小时就该提醒用户先看登录徽标。 */
        sub += ' · <span style="color:#e58600">接口最新一条已经是 ' + minsText(fx.newestAgoMinutes) + '（门槛 2 小时）—— 先确认登录徽标是绿的；绿的说明该范围本身没新货</span>';
      /* 多任务时：每个任务各自的新鲜度分行显示，不再只显示最后一个任务。
         行首显示"筛选条件"（由 monitor 的 condLabel 生成），比任务名直观 */
      var rows = (fx.perTask || []).map(function (t) {
        var bad = !!t.error;
        /* 网络类错误：圆点降成灰色（不是红的），因为它跟账号、跟程序都没关系 */
        var netSoft = bad && !!t.netError && !(Number(t.failedRounds || 0) >= 2);
        var warn = t.degraded;
        return '<div style="font-size:11px;line-height:1.7">'
          + '<span style="color:' + (netSoft ? '#8e8e93' : (bad || warn ? '#ff3b30' : '#34c759')) + '">●</span> '
          + '<b>' + esc(t.cond || t.name || '') + '</b>'
          + ' · ' + esc(t.scope || '全国')
          + ' · ' + (t.raw != null ? t.raw + ' 条' : '-')
          + (t.declared != null ? '（服务端自报 ' + t.declared + ' 条）' : '')
          /* 逐任务也要两个口径：池子里最新 ≠ 过了条件的货最新。
             只显示前一个时，用户看到「最新 12 分钟前」但列表停在几小时前，会认为程序坏了。 */
          + ' · 池子最新 ' + (t.newestAgoMinutes != null ? minsText(t.newestAgoMinutes) : '—')
          + ' · <span style="color:' + (t.newestPassedAgoMinutes != null && t.newestAgoMinutes != null && (t.newestPassedAgoMinutes - t.newestAgoMinutes) >= 60 ? '#e58600' : '#34c759') + '">合格品 '
            + (t.newestPassedAgoMinutes != null ? minsText(t.newestPassedAgoMinutes) : (bad || !(t.raw > 0) ? '—' : '无')) + '</span>'
          + (netSoft
              ? ' <span style="color:#8e8e93">' + esc(t.netText || '网络暂时不通') + '（下一轮自动重试）</span>'
              : (bad ? ' <span style="color:#ff3b30">扫描失败：' + esc(String(t.error).slice(0, 60)) + '</span>' : ''))
          + (t.shortfall ? ' <span style="color:#ff3b30">只取到 ' + t.shortfall.got + ' 条，疑似限流少返</span>' : '')
          + (t.deepText ? ' <span style="color:#007aff">' + esc(t.deepText) + '</span>' : '')
          + (warn ? ' <span style="color:#e58600">疑似降级</span>' : '')
          + '</div>';
      }).join('');
      if (rows.length >= 1) sub += '<div style="margin-top:6px;border-top:1px dashed #d1d1d6;padding-top:6px">' + rows + '</div>';
      /* 商贩自动屏蔽入口：有候选卖家才显示（没有就整块不出现，不占地方）。
         candidates 里 blocked=true 的已经被确认屏蔽，这里只数没屏蔽的。 */
      var sbAll = (fx.sellerSuspects || []);
      var sbNew = sbAll.filter(function (s) { return !s.blocked; });
      if (sbNew.length) {
        var totalCnt = sbNew.reduce(function (a, b) { return a + (b.count || 0); }, 0);
        /* 标题里的门槛文案按"当前开了哪几路信号"来拼，避免出现"≥5 条以上"却把
           只靠昵称进来的 2 条卖家列在下面的自相矛盾（用户会以为程序算错了）。 */
        var crit = [];
        if (fx.autoBlockOn !== false) crit.push('最近 ' + (fx.autoBlockDays || 7) + ' 天内 ≥ ' + (fx.autoBlockMin || 5) + ' 条');
        if (fx.autoBlockByName !== false) crit.push('昵称像商家且 ≥ 2 条');
        if (fx.autoBlockByShop !== false) crit.push('主页 ≥ ' + (fx.autoBlockMinItems || 40) + ' 件在售/认证商户/简介像商家');
        crit.push('疑似矩阵话术');
        if (fx.autoBlockByDeals) crit.push('评价数多');
        var critTxt = crit.length ? ('满足 ' + crit.join(' 或 ') + ' 的卖家') : '卖家';
        /* 【折叠判据】拿上次见过的候选 ID 集合做差集：有几张新面孔就标「新增 N」并强制展开一次。
           首次运行（还没存过集合）不弹开，直接把当前这批记为已知，默认收起 —— 否则第一次用就占地。 */
        var sbIds = sbNew.map(function (s) { return String(s.sellerId || ('nick:' + (s.name || ''))); });
        var sbPrevIds = sbLSGet(SB_SEEN_KEY, null);
        var sbFreshN = 0;
        if (sbPrevIds && sbPrevIds.length !== undefined) {
          var sbPrevSet = {};
          sbPrevIds.forEach(function (k) { sbPrevSet[k] = 1; });
          sbIds.forEach(function (k) { if (!sbPrevSet[k]) sbFreshN++; });
        }
        sbLSSet(SB_SEEN_KEY, sbIds);
        var sbOpen = !!sbLSGet(SB_OPEN_KEY, 0);
        if (sbPrevIds && sbFreshN > 0) { sbOpen = true; sbLSSet(SB_OPEN_KEY, 1); }
        sub += '<div class="sellerbar' + (sbOpen ? ' open' : '') + '" id="__scan_sellerbar">'
          + '<div class="sb-head" data-toggle="1" title="点一下' + (sbOpen ? '收起' : '展开') + '疑似商贩清单">'
          + '<span class="sb-h-ico">🛒</span>'
          + '<span class="sb-h-txt"><b>' + sbNew.length + '</b> 个疑似商贩 · <b>' + totalCnt + '</b> 条商品'
          + (fx.sellerBlocked ? ' · 历史已屏蔽 <b>' + fx.sellerBlocked + '</b> 个' : '') + '</span>'
          + (sbFreshN > 0 ? '<span class="sb-new">新增 ' + sbFreshN + '</span>' : '')
          /* 【2026-11-08】这个按钮原来在 .sb-body 里，栏一收起（display:none）就点不到。
             挪到头部常显：展开能点，收起也能点。data-notoggle 让头部那套「点整行折叠」
             的逻辑放它一马，否则点它等于又切一次折叠状态。 */
          + (fx.sellerBlocked ? '<button class="sb-btn" data-notoggle="1" id="__scan_sb_manage">查看/解除屏蔽名单（' + fx.sellerBlocked + '）</button>' : '')
          + '<span class="sb-chev">' + (sbOpen ? '▴' : '▾') + '</span>'
          + '</div>'
          + '<div class="sb-body">'
          + '<div class="sb-page" data-sbpage="cand">'
          + '<div class="sb-s">' + critTxt + ' —— 多半是商贩。勾选后整只屏蔽，以后他的商品不会再进来；已屏蔽的可以在这里放出来'
          + (fx.shopProbed ? ' · 已收录 ' + fx.shopProbed + ' 个卖家主页' : '') + '</div>'
          + (sbNew.length > 8 ? '<div class="sb-qrow"><input type="text" class="sb-q" placeholder="按昵称筛选这 ' + sbNew.length + ' 个候选…"><span class="sb-qcnt"></span></div>' : '')
          + '<div class="sb-list">' + sbNew.map(function (s, i) {
              /* 同上：0%好评是"没开小店标签"的哨兵值，不是真差评，不展示 */
              var rate = ((Number(s.deals) || 0) > 0 && s.rate) ? (' · 好评率 ' + esc(s.rate)) : '';
              var deals = ((Number(s.deals) || 0) > 0) ? (' · ' + Number(s.deals) + ' 条评价') : '';
              var bqTag = s.shopBq === 'licensedOperation' ? '·持证' : (s.shopBq === 'selfEmployed' ? '·个体户' : (s.shopBq ? '·认证' : ''));
              var shop = (s.shopItems != null) ? ('<span class="sb-dl">主页 ' + s.shopItems + ' 件' + bqTag + '</span>') : '';
              var intro = s.shopIntro ? ('<span class="sb-dl" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(s.shopIntro) + '">“' + esc(String(s.shopIntro).slice(0, 18)) + '”</span>') : '';
              return '<label class="sb-item" data-sbnm="' + esc(s.name || '') + '"><input type="checkbox" value="' + esc(s.sellerId) + '" data-name="' + esc(s.name || '') + '" data-rate="' + esc(s.rate || '') + '" data-deals="' + (s.deals || 0) + '" checked>'
                + '<span class="sb-nm">' + esc(s.name || ('卖家 ' + String(s.sellerId).slice(0, 6))) + '</span>'
                + '<span class="sb-ct">' + s.count + ' 条</span>'
                + (s.why ? '<span class="sb-why">' + esc(s.why) + '</span>' : '')
                + shop + intro
                + (rate ? '<span class="sb-rt">' + esc(s.rate) + '</span>' : '')
                + (deals ? '<span class="sb-dl">' + s.deals + ' 评价</span>' : '')
                /* 「看主页」：怕误判就必须能亲眼核一下这个号在卖什么。
                   放在 label 里面，所以必须拦住 click 的冒泡，否则点它会连带把勾选框切换掉。 */
                + (s.sellerId ? '<button type="button" class="sb-look" data-look="' + esc(s.sellerId) + '" data-lookname="' + esc(s.name || '') + '">看主页</button>' : '')
                + '</label>';
            }).join('') + '</div>'
          + '<div class="sb-act">'
          + '<button class="sb-btn" id="__scan_sb_all">全选</button>'
          + '<button class="sb-btn" id="__scan_sb_none">全不选</button>'
          + '<button class="sb-btn sb-ok" id="__scan_sb_go">屏蔽勾选的卖家（已选 <span id="__scan_sb_sel">0</span> / 候选 ' + sbNew.length + '）</button>'
          + '</div>'
          + '</div>'
          + '<div class="sb-page" data-sbpage="blocked" style="display:none"></div>'
          + '</div></div>';
      } else if (fx.sellerBlocked) {
        sub += '<div class="sellerbar sbm" id="__scan_sellerbar">'
          + '<div class="sb-head flat">'
          + '<span class="sb-h-ico">🛒</span>'
          + '<span class="sb-h-txt">已屏蔽 <b>' + fx.sellerBlocked + '</b> 个卖家 · 目前没有新的疑似商贩</span>'
          + '<button class="sb-btn" data-notoggle="1" id="__scan_sb_manage" style="margin-left:auto">查看/解除屏蔽名单</button>'
          + '</div>'
          + '<div class="sb-body">'
          + '<div class="sb-page" data-sbpage="cand" style="display:none"></div>'
          + '<div class="sb-page" data-sbpage="blocked" style="display:none"></div>'
          + '</div></div>';
      }
      document.getElementById('__scan_sub').innerHTML = sub;
      wireSellerBar();
      if (!window.__scan_sub_tm) window.__scan_sub_tm = setInterval(function () {
        if (!document.getElementById(PANEL_ID)) { clearInterval(window.__scan_sub_tm); window.__scan_sub_tm = null; return; }
        if (state.tab === 'list' && !state.sbManageOpen && document.getElementById(PANEL_ID).style.display !== 'none') loadHits();
      }, 60000);
      if (!items.length && holdOn) {
        v.innerHTML = '<div class="fr" style="text-align:center;color:#8e8e93;padding:40px">'
          + '程序处于<b style="color:#007aff">待命状态</b>，还没有开始扫描<br>'
          + '<span style="font-size:12px">点右上角「▶ 开始监控」就会开始（登录态已经准备好了，立刻生效）</span></div>';
        return;
      }
      if (!items.length) {
        var empty = (state.timeWin > 0 && state.scopeMode !== 'recent')
          ? '最近' + twLabelOf(state.timeWin) + '内没有' + (state.scopeMode === 'unread' ? '没看过的' : '') + '新商品<br><span style="font-size:12px">监控每 ' + (d.interval || '-') + ' 秒扫一次，一有新发布的就会出现在这里<br>想看看更早的，点右上角的时间档位换成「12小时 / 24小时 / 全部」</span>'
          : state.scopeMode === 'recent'
          ? '还没有标记过"看过"的商品<br><span style="font-size:12px">点卡片上的「标记看过」或「打开商品」后会出现在这里，随时可以恢复成没看过</span>'
          : (state.scopeMode === 'all'
            ? '还没有任何记录<br><span style="font-size:12px">监控正在每 ' + (d.interval || '-') + ' 秒扫一次，第一次启动会先把当前在售逐个收进来（分几轮完成，几十分钟内陆续出现）；<br>之后新发布的商品也会自动出现在这里</span>'
             : '当前筛选条件下还没有没看过的记录<br><span style="font-size:12px">监控正在每 ' + (d.interval || '-') + ' 秒扫一次；有新发布的商品会自动出现在这里<br>之前误点过「标记看过」的，点上面的按钮切到「最近看过」就能找回来</span>');
        v.innerHTML = '<div class="fr" style="text-align:center;color:#8e8e93;padding:40px">' + empty + '</div>';
        return;
      }
      var now = Date.now();
      v.innerHTML = items.map(function (x) {
        /* 「新」= 商品发布时间在 30 分钟内（按发布时间，而不是采集时间），更符合真实抢货判断 */
        var t = parsePublishAt(x.publishAt);
        /* 「新」只认发布时间：30 分钟内上架的才算。
           拿不到发布时间就别标（以前回退用 foundAt，导致"刚被收进列表的老货"全被打成新）。 */
        var fresh = isFinite(t) && (now - t) < 1800000 && (now - t) > -60000;
        /* 「0%好评 / 0条评价」是「卖家没开闲鱼小店标签」的哨兵值，不是真的 0 分好评
           实测 700 条里 602 条是这个值，照原样渲染等于把「没数据」说成「差评」。
           新数据 monitor 侧已经置空了，这里再加一层兜底，老数据（已存进 hits.json 的）也一并屏蔽掉。 */
        var hasShopRate = (Number(x.sellerDeals) || 0) > 0 && !!x.sellerRate;
        return '<div class="card' + (x.read ? ' read' : '') + '"><img loading="lazy" src="' + esc(x.pic) + '" onerror="this.style.opacity=.15;this.removeAttribute(\'loading\')">'
          + '<div style="flex:1;min-width:0"><div class="t">' + esc(x.title) + (fresh ? '<span class="new">新</span>' : '') + (x.read ? '<span class="seen">已看</span>' : '') + '</div>'
          + '<div class="p">' + esc(x.priceText) + '</div>'
          + '<div class="m">' + agoText(x) + ' · ' + esc(x.publishAt) + ' · ' + esc(x.area) + ' · ' + esc(x.seller)
          + (x.credit ? ' · <b style="color:#007aff">信用' + esc(x.credit) + '</b>' : '')
          + (hasShopRate ? ' · <b style="color:#8e8e93">' + esc(x.sellerRate) + '好评</b>' : '')
          + (hasShopRate ? ' · ' + Number(x.sellerDeals) + '条评价' : '')
          /* 【修「同一行出现两个互相矛盾的相对时间」】
             relTime 是**采集那一刻**平台自己写的「N小时前发布」，存进 hits 后就是死值，永不更新。
             而卡片开头的 agoText(x) 是按 publishAt 现算的活值。并排渲染就成了：
                 4小时前发布 · 2026/10/23 21:26:51 · 七星区 · xxx · 信用优秀 · 2小时前发布
             同一行两个相对时间互相打脸 —— 用户看到只会认定「程序时间算错了」。
             实测确认两者都没错：relTime = floor(采集时刻 - publishAt)，是快照而非实时。
             所以不删它（偶尔能反推平台侧的粒度），只加前缀标明它是采集时的快照。 */
          + (x.relTime ? ' · <span style="color:#c7c7cc">采集时平台显示' + esc(x.relTime) + '</span>' : '') + '</div>'
          + '<div style="margin-top:8px;display:flex;gap:12px;align-items:center;flex-wrap:wrap">'
          + '<a href="' + esc(safeHttpUrl(x.url)) + '" target="_blank" rel="noopener noreferrer" data-open="' + esc(x.itemId) + '" style="color:#007aff;font-size:12px;font-weight:600;text-decoration:none">打开商品 →</a>'
          + '<span data-read="' + esc(x.itemId) + '" style="color:#ff3b30;font-size:12px;cursor:pointer;font-weight:600">标记看过（移除）</span>'
          + (x.read
            ? '<span data-unread="' + esc(x.itemId) + '" style="color:#8e8e93;font-size:12px;cursor:pointer">恢复未读</span>'
              + '<span style="color:#c7c7cc;font-size:12px">看过 ' + (x.readAt ? fmt(new Date(x.readAt).toISOString()) : '—') + '</span>'
            : '')
          + (x.seller
            ? '<span data-sbname="' + esc(x.seller) + '" data-sbid="' + esc(x.sellerId || '') + '" data-sbrate="' + esc(x.sellerRate || '') + '" data-sbdeals="' + (x.sellerDeals || 0) + '" title="屏蔽卖家「' + esc(x.seller) + '」，以后他的商品不再进来" style="color:#ff9500;font-size:12px;cursor:pointer;font-weight:600">屏蔽此卖家</span>'
            : '')
          + '</div>'
          + '</div></div>';
      }).join('');
      /* 统一事件委托：无论列表渲染 50 条还是 3000 条，只挂 1 个点击监听，降低内存占用与重绘耗时 */
      v.__scanListItems = items;
      if (!v.__scanListDelegated) {
        v.__scanListDelegated = true;
        v.addEventListener('click', function (ev) {
          var t = ev.target;
          if (!t || !t.closest) return;
          var openEl = t.closest('[data-open]');
          if (openEl && v.contains(openEl)) {
            var oid = openEl.getAttribute('data-open');
            if (!oid) return;
            /* 点开链接 → 只置灰（read），不 hidden，商品原地留着 */
            fetch('/__scan/read', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ itemId:oid }) })
              .then(function () { setTimeout(loadHits, 400); }).catch(function(){});
            return;
          }
          var readEl = t.closest('[data-read]');
          if (readEl && v.contains(readEl)) {
            var rid = readEl.getAttribute('data-read');
            if (!rid) return;
            var curList = v.__scanListItems || [];
            var cur = curList.filter(function (a) { return a.itemId === rid; })[0] || { itemId: rid, title: '' };
            fetch('/__scan/hide', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ itemId:rid }) })
              .then(function () { showUndo(cur); setTimeout(loadHits, 400); }).catch(function(){});
            return;
          }
          var unreadEl = t.closest('[data-unread]');
          if (unreadEl && v.contains(unreadEl)) {
            var uid = unreadEl.getAttribute('data-unread');
            if (!uid) return;
            fetch('/__scan/unread', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ itemId:uid }) })
              .then(function (r) { return r.json(); })
              .then(function (j) { toast(j && j.ok ? '已恢复为没看过' : '恢复失败'); loadHits(); })
              .catch(function (e) { toast('恢复失败：' + e.message); });
            return;
          }
          /* 卡片上「屏蔽此卖家」：看到就点，立刻生效。
             优先用 seller_id（可靠）；id 缺失时退回昵称（monitor 侧同样有昵称兜底）。 */
          var sbEl = t.closest('[data-sbname]');
          if (sbEl && v.contains(sbEl)) {
            var name = sbEl.getAttribute('data-sbname');
            var sid = sbEl.getAttribute('data-sbid');
            var rate = sbEl.getAttribute('data-sbrate');
            var deals = Number(sbEl.getAttribute('data-sbdeals') || 0);
            if (!confirm('屏蔽卖家「' + name + '」？\n\n以后他的商品不会再进列表，已进来的会当场撤掉。\n以后想放出来，在顶部「查看/解除屏蔽名单」里解除。')) return;
            fetch('/__scan/sellerblock', { method:'POST', headers:{'content-type':'application/json'},
                body: JSON.stringify({ block: [{ sellerId: sid || ('nick:' + name), name: name, rate: rate, deals: deals }] }) })
              .then(function (r) { return r.json(); })
              .then(function (j) { toast(j && j.ok ? ('已屏蔽「' + name + '」，撤掉 ' + (j.dropped || 0) + ' 条') : '屏蔽失败'); loadHits(); })
              .catch(function (e) { toast('屏蔽失败：' + e.message); });
          }
        });
      }
    }).catch(function (e) {
      v.innerHTML = '<div class="fr" style="color:#ff3b30">读取失败：' + esc(e.message) + '</div>';
      /* 【修 BUG-P2：连不上监控进程时，徽标会永远卡在"登录状态读取中…"】
         以前这里只清了列表区，标题行那颗圆点徽标没人管，
         它就一直停在上电时的占位文案「登录状态读取中…」。
         用户看到一颗永远不绿的点和一片空白列表，很自然地说成"启动不了、一直没登录" ——
         而真实原因跟登录毫无关系，是面板根本没连上监控（进程已退出 / 端口被占 / 请求超时）。

         所以这里必须把徽标改成明确的"连不上"，并把红色横幅也压掉：
         登录失效的横幅会误导用户去扫码，可实际问题在进程不在登录。 */
      var box = document.getElementById('__scan_lgn');
      var txt = document.getElementById('__scan_lgn_txt');
      var btn = document.getElementById('__scan_lgn_btn');
      if (box && txt) {
        box.className = 'lgn bad';
        txt.textContent = '连不上监控进程';
        box.title = '拿不到 /__scan/hits.json：' + e.message
          + '\n\n这不是登录问题。请确认监控窗口还在运行；'
          + '\n如果窗口闪一下就没了，双击【闲鱼扫货监控.exe】重新启动。';
        if (btn) { btn.className = 'lgn-btn'; btn.textContent = '重新启动监控'; }
      }
      var bar = document.getElementById('__scan_loginbar');
      if (bar) bar.style.display = 'none';
    });
  }


    return {
      scopeLabel: scopeLabel,
      showUndo: showUndo,
      hideUndo: hideUndo,
      showAbout: showAbout,
      loadHits: loadHits
    };
  };
})(typeof window !== 'undefined' ? window : globalThis);
