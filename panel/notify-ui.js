/* 闲鱼扫货监控 · 推送设置卡片模块（从 panel/inject.js 纯搬家拆出） */
(function (root) {
  var ns = root.__SCAN_PANEL = root.__SCAN_PANEL || {};

  ns.createNotifyUI = function createNotifyUI(deps) {
    var state = deps.state;
    var esc = deps.esc;

  /* ===== 推送设置卡片 =====
     配置来源：GET /__scan/config 返回的 conf.notify（凭据只带 filled/len，不带明文）。
     提交方式：跟"保存并生效"一起 POST /__scan/config 的 notify 字段，
     空字符串 = 保留旧值（服务端 mergeNotifyConfig 处理），所以改开关不会把已填的 key 清掉。

     【下拉选渠道 2026-10-29】
     以前 6 个渠道各占一整块（勾选框 + 输入框 + 三行提示），整张卡片 40 多行，得滑好几次才看得完。
     现在一个下拉选「配哪个渠道」，下面只渲染选中那个的输入框，卡片高度降到约 1/5。
     关键约束：没被渲染的渠道没有 DOM —— 各渠道的勾选状态和已输入的值必须另存一份草稿
     （notifyDraft），切换下拉时先 commit 当前面板再换。否则 readNotifyForm 按 DOM 遍历时，
     未显示的渠道会被当成"用户取消勾选"而全部关掉（这个坑在改版前不存在，因为 DOM 里一直有）。 */
  var NOTIFY_CHANS = [
    { key: 'serverchan', title: 'Server酱（微信推送）',
      hint: '在 sct.ftqq.com 注册后拿 SendKey。免费版每天 5 条。',
      fields: [{ f: 'sendkey', label: 'SendKey', ph: 'SCT 开头的密钥' }] },
    { key: 'wecom', title: '企业微信群机器人',
      hint: '群设置 → 群机器人 → 添加 → 复制 Webhook。限 20 条/分钟，超了本程序会自动排队等待。',
      fields: [{ f: 'webhook', label: 'Webhook 地址', ph: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...' }] },
    { key: 'feishu', title: '飞书群机器人',
      hint: '群设置 → 群机器人 → 自定义机器人 → 复制 Webhook；开了「签名校验」就把密钥也填上。',
      fields: [{ f: 'webhook', label: 'Webhook 地址', ph: 'https://open.feishu.cn/open-apis/bot/v2/hook/...' },
               { f: 'secret', label: '签名密钥（没开签名校验就留空）', ph: '签名校验密钥' }] },
    { key: 'gotify', title: 'Gotify（自建推送）',
      hint: '自己搭的 Gotify 服务器。地址填到根路径即可，程序会自动补 /message。',
      fields: [{ f: 'url', label: '服务器地址', ph: 'https://gotify.example.com' },
               { f: 'token', label: '应用 Token', ph: 'A.xxxxxx' },
               { f: 'priority', label: '优先级（0-10，默认 5）', type: 'number', min: 0, max: 10, step: 1 }] },
    { key: 'bark', title: 'Bark（iOS 推送）',
      hint: 'App Store 装 Bark → 打开 App 首页，顶部那条 https://api.day.app/xxxx 就是你的推送地址，'
        + '整条复制粘进来（末尾那段是 DeviceKey，必须带上）。走官方 POST /push 接口，正文放请求体，'
        + '不受网址长度限制；自建的老版本 Bark 若没有 /push 会自动回落到 GET 方式。',
      fields: [{ f: 'url', label: 'Bark 地址', ph: 'https://api.day.app/你的DeviceKey' }] },
    { key: 'generic', title: '自定义 Webhook（钉钉/Slack/其他）',
      hint: '按下面的类型拼请求体。选「裸文本」就发 {"text": "..."}。',
      fields: [{ f: 'url', label: 'Webhook 地址', ph: 'https://oapi.dingtalk.com/robot/send?access_token=...' },
               { f: 'type', label: '请求体格式', type: 'select',
                 options: [['wecom', '企业微信格式'], ['dingtalk', '钉钉格式'], ['feishu', '飞书格式'], ['slack', 'Slack 格式'], ['text', '裸文本 {"text"}']] }] }
  ];
  var notifyDraft = null;    /* 各渠道表单草稿（含未显示的渠道），切换下拉时同步 */
  var notifyServer = null;   /* 服务端给的 channels 原样，只用来取 filled/len/priority */
  var notifyCurChan = '';    /* 当前显示的渠道 key */

  function notifyInitState() {
    var ch = (state.conf.notify && state.conf.notify.channels) || {};
    notifyServer = ch;
    notifyDraft = {};
    NOTIFY_CHANS.forEach(function (C) {
      var src = ch[C.key] || {};
      var vals = {};
      C.fields.forEach(function (F) {
        if (F.type === 'select') vals[F.f] = src[F.f] || (F.options[0] ? F.options[0][0] : '');
        else if (F.type === 'number') vals[F.f] = (typeof src[F.f] === 'number' ? String(src[F.f]) : '');
        else vals[F.f] = '';
      });
      notifyDraft[C.key] = { enabled: !!src.enabled, vals: vals, cleared: [] };
    });
    /* 默认选中第一个已启用的渠道；一个都没启用就选 Bark（目前实际在用的就是这个） */
    var pick = '';
    NOTIFY_CHANS.forEach(function (C) { if (!pick && notifyDraft[C.key].enabled) pick = C.key; });
    notifyCurChan = pick || 'bark';
  }
  /* 把当前面板 DOM 里的输入回写到草稿。任何"要先读再说"的动作
     （切换下拉、保存、点清除）都必须先调它，否则刚敲的字会丢。 */
  function notifyCommitPanel() {
    if (!notifyDraft || !notifyCurChan) return;
    var d = notifyDraft[notifyCurChan];
    var cb = document.querySelector('[data-nch="' + notifyCurChan + '"]');
    if (cb) d.enabled = !!cb.checked;
    document.querySelectorAll('[data-nf]').forEach(function (el) {
      var k = String(el.getAttribute('data-nf')).split('.');
      if (k[0] !== notifyCurChan) return;
      d.vals[k[1]] = el.value;
    });
  }
  /* 下拉项文案：一眼看出哪个渠道已启用 / 已填地址，不用逐个点开确认 */
  function notifyChanLabel(C) {
    var d = notifyDraft[C.key] || {};
    var tags = [];
    if (d.enabled) tags.push('已启用');
    var hasCfg = C.fields.some(function (F) {
      var o = (notifyServer[C.key] || {})[F.f];
      return !!(o && typeof o === 'object' && o.filled);
    });
    if (hasCfg) tags.push('已填地址');
    return C.title + '　' + (tags.length ? '· ' + tags.join('、') : '· 未配置');
  }
  function notifyChanPanelHtml() {
    var C = NOTIFY_CHANS.filter(function (x) { return x.key === notifyCurChan; })[0] || NOTIFY_CHANS[0];
    var d = notifyDraft[C.key];
    var src = notifyServer[C.key] || {};
    var h = '<div class="fr" style="padding:12px 14px">'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;color:#1d1d1f;cursor:pointer;margin-bottom:11px">'
      + '<input type="checkbox" data-nch="' + C.key + '"' + (d.enabled ? ' checked' : '') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + esc(C.title)
      + '<button type="button" class="btn" data-ntest="' + C.key + '" style="margin-left:auto;padding:4px 10px;font-size:11px">测试</button>'
      + '</label>';
    C.fields.forEach(function (F) {
      var o = src[F.f];
      var isCfg = o && typeof o === 'object' && o.filled !== undefined;
      var cleared = (d.cleared || []).indexOf(F.f) >= 0;
      var val = d.vals[F.f] == null ? '' : d.vals[F.f];
      if (F.type === 'select') {
        h += '<div style="margin-bottom:6px"><span class="lb">' + esc(F.label) + '</span>'
          + '<select data-nf="' + C.key + '.' + F.f + '">'
          + F.options.map(function (op) {
            return '<option value="' + esc(op[0]) + '"' + (String(val) === String(op[0]) ? ' selected' : '') + '>' + esc(op[1]) + '</option>';
          }).join('')
          + '</select></div>';
        return;
      }
      if (F.type === 'number') {
        h += '<div style="margin-bottom:6px"><span class="lb">' + esc(F.label) + '</span>'
          + '<input type="number" data-nf="' + C.key + '.' + F.f + '" value="' + esc(String(val)) + '"'
          + ' min="' + F.min + '" max="' + F.max + '" step="' + (F.step || 1) + '"></div>';
        return;
      }
      /* 凭据/地址类：已配置时不回显明文，只显示 ●●●●●● 与字符数 */
      var phTxt = cleared ? '点「保存」后清空'
        : (isCfg && o.filled ? '●●●●●● 已配置（' + (o.len || 0) + ' 字符），留空 = 不改' : (F.ph || ''));
      var clrBtn = (isCfg && o.filled && !cleared)
        ? '<span data-nclr="' + C.key + '.' + F.f + '" style="margin-left:6px;font-size:11px;color:#ff3b30;cursor:pointer;text-decoration:underline;flex-shrink:0">清除</span>'
        : (cleared ? '<span style="margin-left:6px;font-size:11px;color:#8e8e93;flex-shrink:0">已标记清除</span>' : '');
      h += '<div style="margin-bottom:6px"><span class="lb">' + esc(F.label) + clrBtn + '</span>'
        + '<input type="text" data-nf="' + C.key + '.' + F.f + '" value="' + esc(String(val)) + '"'
        + ' placeholder="' + esc(phTxt) + '"></div>';
    });
    if (C.hint) h += '<div style="font-size:11px;color:#8e8e93;line-height:1.7;margin-top:8px">' + C.hint + '</div>';
    h += '</div>';
    return h;
  }
  function notifyRedrawChan() {
    var box = document.getElementById('__scan_nt_chanbox');
    if (box) box.innerHTML = notifyChanPanelHtml();
    notifyBindChanCtl();
  }
  /* 面板内按钮：测试 / 清除。每次 innerHTML 重绘都得重绑。 */
  function notifyBindChanCtl() {
    document.querySelectorAll('[data-ntest]').forEach(function (b) {
      b.onclick = function (e) { e.preventDefault(); notifyDoTest(b.getAttribute('data-ntest')); };
    });
    document.querySelectorAll('[data-nclr]').forEach(function (s) {
      s.onclick = function (e) {
        e.preventDefault();
        notifyCommitPanel();
        var p = String(s.getAttribute('data-nclr')).split('.');
        var d = notifyDraft[p[0]]; if (!d) return;
        if (d.cleared.indexOf(p[1]) < 0) d.cleared.push(p[1]);
        d.vals[p[1]] = '';
        notifyRedrawChan();
      };
    });
  }

  function notifyCard() {
    var n = state.conf.notify || {};
    notifyInitState();

    var html = '<div class="fr" style="margin-bottom:12px;padding:12px 14px">'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;color:#1d1d1f;cursor:pointer">'
      + '<input type="checkbox" id="__scan_nt_on"' + (n.enabled === false ? '' : ' checked') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '启用推送</label>'
      + '<div class="row2" style="margin-top:10px">'
      + '<div><span class="lb">每条消息最多装几件</span>'
      + '<input type="number" id="__scan_nt_per" min="1" max="50" step="1" value="' + esc(String(n.maxItemsPerMessage || 15)) + '"></div>'
      + '<div><span class="lb">超时（毫秒）</span>'
      + '<input type="number" id="__scan_nt_timeout" min="3000" max="120000" step="1000" value="' + esc(String(n.timeoutMs || 15000)) + '"></div>'
      + '</div>'
      + '<div class="row2" style="margin-top:8px">'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer;padding:6px 0">'
      + '<input type="checkbox" id="__scan_nt_drop"' + (n.priceDropNotify === false ? '' : ' checked') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '降价时重推</label>'
      + '<div><span class="lb">降价幅度至少（%）</span>'
      + '<input type="number" id="__scan_nt_droppct" min="0.5" max="90" step="0.5" value="' + esc(String(Math.round((n.priceDropPct || 0.03) * 1000) / 10)) + '"></div>'
      + '</div>'
      + '<label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#6e6e73;cursor:pointer;margin-top:8px">'
      + '<input type="checkbox" id="__scan_nt_onlyinc"' + (n.onlyIncreaseRenotify === false ? '' : ' checked') + ' style="width:15px;height:15px;accent-color:#ff9500;cursor:pointer">'
      + '降价但综合分没提升就<b style="margin:0 2px">不</b>重复打扰（防同价反复推，推荐开）</label>'
      + '<div style="font-size:11px;color:#8e8e93;line-height:1.7;margin-top:8px">'
      + '综合分 = 价格分 50 + 卖家分 30 + 新鲜分 20，降价额外加成（≥8% 加 5、≥20% 加 10）。'
      + '同价位区间里越便宜、卖家越好、发布越新，分数越高。</div>'
      + '</div>';

    /* 6 个渠道收进一个下拉，只渲染选中的那个；其余渠道的状态由 notifyDraft 保存 */
    html += '<div class="fr" style="margin-bottom:12px;padding:12px 14px">'
      + '<span class="lb" style="display:block;margin-bottom:6px">推送渠道（选一个来配置，可同时启用多个）</span>'
      + '<select id="__scan_nt_chan" style="width:100%;font-size:13px;font-weight:600">'
      + NOTIFY_CHANS.map(function (C) {
        return '<option value="' + esc(C.key) + '"' + (C.key === notifyCurChan ? ' selected' : '') + '>'
          + esc(notifyChanLabel(C)) + '</option>';
      }).join('')
      + '</select>'
      + '<div id="__scan_nt_chanbox" style="margin-top:10px"></div>'
      + '</div>';

    html += '<div class="fr" style="margin-bottom:12px;padding:12px 14px">'
      + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">'
      + '<button type="button" class="btn g" id="__scan_nt_testall" style="padding:6px 12px;font-size:12px">测试全部已启用渠道</button>'
      + '<button type="button" class="btn" id="__scan_nt_hist" style="padding:6px 12px;font-size:12px">查看推送记录</button>'
      + '<span id="__scan_nt_result" style="font-size:12px;color:#8e8e93"></span>'
      + '</div>'
      + '<div id="__scan_nt_histbox" style="display:none;margin-top:10px;max-height:260px;overflow:auto;font-family:ui-monospace,Consolas,monospace;font-size:11px;line-height:1.7;color:#3a3a3c;background:#f7f7fa;border-radius:6px;padding:10px"></div>'
      + '<div id="__scan_nt_stats" style="font-size:11px;color:#8e8e93;margin-top:8px"></div>'
      + '</div>';
    return html;
  }


  /* 【下拉选渠道 2026-10-29】"清除"标记不再单独存一份数组：每个渠道的净空状态
     已经由 notifyDraft[chan].cleared 记着了（未显示的渠道也必须记住，否则切走再切回、
     或直接点保存时，清除标记就丢了）。这里只保留从草稿拼 payload 的逻辑。 */

  /* 从推送卡片读表单。规则：
     · 凭据/地址类（data-nf="chan.field"）空串 → 不放进 payload（服务端保留旧值）
     · 勾选框 data-nch="chan" → channels[chan].enabled
     · generic.type 是 select，始终提交（它有默认值，不存在"没说"的情况）
     · 数字字段空串 → 不提交（用服务端默认值）
     · 点了"清除"的字段 → channels[chan].__clear = ['field'] + 该字段空串
     关键：数据来源是 notifyDraft（含未显示的渠道），不是 DOM。先 notifyCommitPanel()
     把当前显示的渠道同步进草稿，再整份拼——否则未显示的渠道会被当成"全部取消勾选"。 */
  function readNotifyForm() {
    /* 兜底：正常路径下 notifyCard() 已经初始化过草稿，但如果保存被别处触发
       （或卡片渲染失败），这里补一次，避免 notifyDraft 为 null 时抛异常把整次保存带走。 */
    if (!notifyDraft) notifyInitState();
    notifyCommitPanel();
    var out = { channels: {} };
    var on = document.getElementById('__scan_nt_on');    if (on) out.enabled = !!on.checked;
    var per = document.getElementById('__scan_nt_per');
    if (per && per.value.trim() !== '') out.maxItemsPerMessage = Math.max(1, Math.min(50, Number(per.value) || 15));
    var to = document.getElementById('__scan_nt_timeout');
    if (to && to.value.trim() !== '') out.timeoutMs = Math.max(3000, Math.min(120000, Number(to.value) || 15000));
    var dp = document.getElementById('__scan_nt_drop');
    if (dp) out.priceDropNotify = !!dp.checked;
    var dpp = document.getElementById('__scan_nt_droppct');
    if (dpp && dpp.value.trim() !== '') out.priceDropPct = Math.max(0.005, Math.min(0.9, (Number(dpp.value) || 3) / 100));
    var oi = document.getElementById('__scan_nt_onlyinc');
    if (oi) out.onlyIncreaseRenotify = !!oi.checked;

    NOTIFY_CHANS.forEach(function (C) {
      var d = notifyDraft[C.key] || { enabled: false, vals: {}, cleared: [] };
      var o = { enabled: !!d.enabled };
      C.fields.forEach(function (F) {
        var v = d.vals[F.f];
        if (F.type === 'select') { o[F.f] = v || F.options[0][0]; return; }
        if (F.type === 'number') {
          if (v === '' || v == null) return;              /* 空 = 不改，用服务端默认 */
          var nn = Number(v); if (isFinite(nn)) o[F.f] = nn;
          return;
        }
        if (v != null && String(v).trim() !== '') o[F.f] = String(v);   /* 空 = 不改 */
      });
      (d.cleared || []).forEach(function (f) {
        o[f] = '';
        if (!Array.isArray(o.__clear)) o.__clear = [];
        if (o.__clear.indexOf(f) < 0) o.__clear.push(f);
        /* gotify 的 token 被清掉后渠道本身就没法用了，顺手取消勾选，
           免得保存后界面显示"已启用"但实际发不出去 */
        if (C.key === 'gotify' && f === 'token') o.enabled = false;
      });
      out.channels[C.key] = o;
    });
    return out;
  }

  /* 测试单个渠道 / 全部已启用渠道。提成模块级是因为下拉重绘后按钮会被重建，
     不能只在 bindNotifyUI 的闭包里活着。 */
  function notifyDoTest(chan) {
    var box = document.getElementById('__scan_nt_result');
    var showRes = function (d) {
      if (!box) return;
      if (d.empty) { box.textContent = d.msg || '没有启用任何渠道'; box.style.color = '#ff3b30'; return; }
      var parts = (d.results || []).filter(function (r) { return r.channel !== 'log'; }).map(function (r) {
        return (r.ok ? '✅ ' : '❌ ') + r.channel + (r.ok ? '' : '（' + (r.errors && r.errors[0] ? r.errors[0] : '失败') + '）');
      });
      box.textContent = parts.join('　');
      box.style.color = d.ok ? '#34c759' : '#ff3b30';
    };
    if (box) { box.textContent = '测试中...'; box.style.color = '#8e8e93'; }
    fetch('/__scan/notifytest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(chan ? { chan: chan } : {}) })
      .then(function (r) { return r.json(); })
      .then(showRes)
      .catch(function (e) { if (box) { box.textContent = '测试失败: ' + e.message; box.style.color = '#ff3b30'; } });
  }

  /* 推送卡片上的按钮：下拉切换 / 看记录 / 测试全部。
     渠道内的「测试」「清除」由 notifyBindChanCtl() 负责（每次重绘都重绑）。 */
  function bindNotifyUI() {
    var sel = document.getElementById('__scan_nt_chan');
    if (sel) {
      sel.onchange = function () {
        notifyCommitPanel();          /* 先把当前渠道刚敲的字收进草稿 */
        notifyCurChan = this.value;
        notifyRedrawChan();           /* 再渲染新渠道 */
      };
    }
    /* 首次渲染选中的渠道。放在这里而不是 notifyCard() 里，是因为 notifyCard 只返回字符串，
       那时元素还没进 DOM，innerHTML 赋值会把它冲掉。 */
    notifyRedrawChan();
    var all = document.getElementById('__scan_nt_testall');
    if (all) all.onclick = function () { notifyDoTest(null); };
    var hist = document.getElementById('__scan_nt_hist');
    var histBox = document.getElementById('__scan_nt_histbox');
    var statsEl = document.getElementById('__scan_nt_stats');
    if (hist && histBox) {
      hist.onclick = function () {
        if (histBox.style.display !== 'none') { histBox.style.display = 'none'; return; }
        histBox.style.display = 'block';
        histBox.textContent = '读取中...';
        fetch('/__scan/notifyhist?t=' + Date.now()).then(function (r) { return r.json(); }).then(function (d) {
          if (statsEl) statsEl.textContent = '累计成功 ' + ((d.stats && d.stats.sent) || 0) + ' 次 / 失败 ' + ((d.stats && d.stats.failed) || 0) + ' 次　价格记忆 ' + (d.priceMemoryCount || 0) + ' 件';
          var its = d.items || [];
          if (!its.length) { histBox.textContent = '还没有推送记录。点「测试全部已启用渠道」发一条试试。'; return; }
          histBox.innerHTML = its.map(function (x) {
            var ok = x.ok !== false;
            return '<div style="padding:3px 0;border-bottom:1px solid #d1d1d6">'
              + '<span style="color:' + (ok ? '#34c759' : '#ff3b30') + '">' + (ok ? '✅' : '❌') + '</span> '
              + esc(String(x.channel || '')) + ' · ' + esc(String(x.at || '').replace('T', ' ').slice(0, 19))
              + ' · ' + esc(String(x.title || '').slice(0, 40))
              + (ok ? '' : '<br><span style="color:#ff3b30">' + esc(String(x.error || '').slice(0, 160)) + '</span>')
              + '</div>';
          }).join('');
        }).catch(function (e) { histBox.textContent = '读取失败: ' + e.message; });
      };
    }
    /* 记录面板一进来就先显示一次累计统计 */
    if (statsEl) {
      fetch('/__scan/notifyhist?t=' + Date.now()).then(function (r) { return r.json(); }).then(function (d) {
        statsEl.textContent = '累计成功 ' + ((d.stats && d.stats.sent) || 0) + ' 次 / 失败 ' + ((d.stats && d.stats.failed) || 0) + ' 次　价格记忆 ' + (d.priceMemoryCount || 0) + ' 件';
      }).catch(function () {});
    }
  }


    return {
      NOTIFY_CHANS: NOTIFY_CHANS,
      notifyInitState: notifyInitState,
      notifyCommitPanel: notifyCommitPanel,
      notifyCard: notifyCard,
      readNotifyForm: readNotifyForm,
      notifyDoTest: notifyDoTest,
      bindNotifyUI: bindNotifyUI
    };
  };
})(typeof window !== 'undefined' ? window : globalThis);
