/* 闲鱼扫货监控 · 商贩自动屏蔽与卖家主页预览模块（从 panel/inject.js 纯搬家拆出） */
(function (root) {
  var ns = root.__SCAN_PANEL = root.__SCAN_PANEL || {};

  ns.createSeller = function createSeller(deps) {
    var state = deps.state;
    var esc = deps.esc;
    var safeHttpUrl = deps.safeHttpUrl || function (u) { return /^https?:\/\//i.test(String(u || '').trim()) ? String(u).trim() : '#'; };
    var spTime = deps.spTime;
    var toast = deps.toast;
    var loadHits = deps.loadHits;

  /* ---------- 商贩自动屏蔽（顶部条 + 勾选名单）----------
     数据来自 monitor 每轮算的 fresh.sellerSuspects（最近 N 天该卖家出现 ≥ 阈值条）。
     这里只负责"确认"：勾哪些、点屏蔽。真正落库在 /__scan/sellerblock。
     用昵称兜底提交时，key 形如 'nick:xxx'，monitor 侧同样按昵称匹配。 */
  /* 【折叠状态 2026-11-03】
     两个键：sbopen 记住用户上次是展开还是收起；sbseen 记住上次见过的候选 ID 集合。
     有新候选（sbseen 里没有的 ID）时才自动展开一次并标「新增 N」——
     这是「折叠会不会让我漏掉新商贩」这个疑虑的答案：不会，有人新冒出来它会自己弹开。 */
  var SB_OPEN_KEY = '__scan_sbopen', SB_SEEN_KEY = '__scan_sbseen';
  /* 【2026-11-08】「查看/解除屏蔽名单」是列表视图里打开的一个子页面。
     它开着的时候必须让 60 秒自动刷新停手 —— 否则用户正勾着卖家，
     整块 #__scan_view 被换成商品卡片，体感就是「点了没反应」。
     loadHits() 一进来就把这个标志清掉：任何主动重绘列表都算退出管理视图。 */
  function sbLSGet(k, d) { try { var v = window.localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
  function sbLSSet(k, v) { try { window.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }
  function sellerBlockPost(ids, names) {
    var block = ids.map(function (id, i) {
      return { sellerId: id, name: (names && names[i]) || '', rate: '', deals: 0 };
    });
    return fetch('/__scan/sellerblock', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ block: block }) })
      .then(function (r) { return r.json(); });
  }
  /* 【2026-11-08】从名单页切回候选页。两页都在同一个商贩栏里，只是显示谁的问题。 */
  function sbShowCand() {
    var bar = document.getElementById('__scan_sellerbar');
    if (!bar) return;
    var candPage = bar.querySelector('[data-sbpage="cand"]');
    var blockedPage = bar.querySelector('[data-sbpage="blocked"]');
    if (blockedPage) { blockedPage.style.display = 'none'; blockedPage.innerHTML = ''; }
    if (candPage) candPage.style.display = 'block';
    state.sbManageOpen = false;
  }
  function wireSellerBar() {
    var bar = document.getElementById('__scan_sellerbar');
    if (!bar) return;
    var btnAll = document.getElementById('__scan_sb_all');
    var btnNone = document.getElementById('__scan_sb_none');
    var btnGo = document.getElementById('__scan_sb_go');
    var btnManage = document.getElementById('__scan_sb_manage');
    wireLookBtns(bar);
    /* 【折叠头】点整行展开/收起，并把状态写进 localStorage —— 刷新后保持你上次的选择。 */
    var sbHead = bar.querySelector('.sb-head[data-toggle="1"]');
    if (sbHead) sbHead.onclick = function (e) {
      /* 头部里现在有「查看/解除屏蔽名单」按钮，点它不该顺带折叠一次 */
      if (e && e.target && e.target.closest && e.target.closest('[data-notoggle]')) return;
      var open = !bar.classList.contains('open');
      if (open) bar.classList.add('open'); else bar.classList.remove('open');
      sbLSSet(SB_OPEN_KEY, open ? 1 : 0);
      var ch = bar.querySelector('.sb-chev');
      if (ch) ch.textContent = open ? '▴' : '▾';
      sbHead.setAttribute('title', '点一下' + (open ? '收起' : '展开') + '疑似商贩清单');
    };
    /* 【按昵称筛选】只藏不该看的行，不动勾选状态；全选/全不选也只作用于看得见的那些，
       否则「筛着筛着点了全选」会把筛掉的一起勾上，屏蔽时才发现多删了。 */
    var sbQ = bar.querySelector('.sb-q');
    if (sbQ) sbQ.oninput = function () {
      var q = String(sbQ.value || '').trim().toLowerCase();
      var n = 0;
      bar.querySelectorAll('.sb-list .sb-item').forEach(function (it) {
        var nm = String(it.getAttribute('data-sbnm') || '').toLowerCase();
        var hit = !q || nm.indexOf(q) >= 0;
        if (hit) { it.classList.remove('hide'); n++; } else { it.classList.add('hide'); }
      });
      var cnt = bar.querySelector('.sb-qcnt');
      if (cnt) cnt.textContent = q ? ('匹配 ' + n + ' 个') : '';
    };
    var sbVisible = function (c) { var it = c.closest('.sb-item'); return !it || !it.classList.contains('hide'); };
    /* 【勾选实时计数 2026-11-08】按钮上那个数字以前写死成候选总数（sbNew.length），
       勾 2 个人也显示 17，看着像"不同步"。改成「已选 K / 候选 N」，K 随勾选实时刷新；
       K=0 时按钮置灰，省得点了才弹「先勾选要屏蔽的卖家」。
       注意：全选/全不选只作用于"看得见的行"（按昵称筛选后），但计数按全部已勾统计 ——
       因为点屏蔽时提交的也是全部已勾的，数字必须等于真正会被屏蔽的个数。 */
    var sbGo = document.getElementById('__scan_sb_go');
    var sbSel = document.getElementById('__scan_sb_sel');
    var sbRefresh = function () {
      var k = 0;
      bar.querySelectorAll('[data-sbpage="cand"] .sb-list input[type=checkbox]').forEach(function (c) { if (c.checked) k++; });
      if (sbSel) sbSel.textContent = String(k);
      if (sbGo) sbGo.disabled = (k === 0);
    };
    bar.querySelectorAll('[data-sbpage="cand"] .sb-list input[type=checkbox]').forEach(function (c) { c.onchange = sbRefresh; });
    if (btnAll) btnAll.onclick = function () { bar.querySelectorAll('[data-sbpage="cand"] .sb-list input[type=checkbox]').forEach(function (c) { if (sbVisible(c)) c.checked = true; }); sbRefresh(); };
    if (btnNone) btnNone.onclick = function () { bar.querySelectorAll('[data-sbpage="cand"] .sb-list input[type=checkbox]').forEach(function (c) { if (sbVisible(c)) c.checked = false; }); sbRefresh(); };
    sbRefresh();
    if (btnManage) btnManage.onclick = function () {
      /* 【2026-11-08】名单不再把下面的商品列表整块换掉，而是这一栏自己翻页：
         「候选页」和「名单页」都住在同一个商贩栏里，点「查看已屏蔽名单」就地切换，
         商品列表一眼不动。用户原话是「别又加一个窗口」。
         翻页期间 sbManageOpen=true，60 秒自动刷新先停手，免得正勾着人被冲掉。 */
      var barEl = document.getElementById('__scan_sellerbar');
      if (!barEl) return;
      var candPage = barEl.querySelector('[data-sbpage="cand"]');
      var blockedPage = barEl.querySelector('[data-sbpage="blocked"]');
      if (!blockedPage) return;
      barEl.classList.add('open');
      state.sbManageOpen = true;
      blockedPage.innerHTML = '<div class="sb-s">正在读取已屏蔽名单…</div>';
      if (candPage) candPage.style.display = 'none';
      blockedPage.style.display = 'block';
      fetch('/__scan/sellerblock?t=' + Date.now()).then(function (r) { return r.json(); }).then(function (j) {
        var list = ((j && j.blocked) || []).slice().sort(function (a, b) {
          return (Number(b && b.at) || 0) - (Number(a && a.at) || 0);
        });
        if (!list.length) {
          blockedPage.innerHTML = '<div class="sb-s">当前没有已屏蔽的卖家</div>'
            + '<div class="sb-act"><button class="sb-btn" id="__scan_sb_back">返回候选</button></div>';
          var bk0 = document.getElementById('__scan_sb_back');
          if (bk0) bk0.onclick = sbShowCand;
          return;
        }
        var rows = list.map(function (s2) {
          var whyTxt = String(s2.why || '').trim();
          return '<label class="sb-item" data-sbnm="' + esc((s2.name || '') + ' ' + whyTxt) + '"><input type="checkbox" value="' + esc(s2.sellerId) + '" data-name="' + esc(s2.name || '') + '">'
            + '<span class="sb-nm">' + esc(s2.name || ('卖家 ' + String(s2.sellerId).slice(0, 6))) + '</span>'
            + (whyTxt ? '<span class="sb-why">' + esc(whyTxt) + '</span>' : '')
            + (((Number(s2.deals) || 0) > 0 && s2.rate) ? '<span class="sb-rt">' + esc(s2.rate) + '</span>' : '')
            + (((Number(s2.deals) || 0) > 0) ? '<span class="sb-dl">' + Number(s2.deals) + ' 评价</span>' : '')
            /* 已经屏蔽错了也能先看一眼再决定放不放出来 */
            + (s2.sellerId ? '<button type="button" class="sb-look" data-look="' + esc(s2.sellerId) + '" data-lookname="' + esc(s2.name || '') + '">看主页</button>' : '')
            + '</label>';
        }).join('');
        blockedPage.innerHTML = '<div class="sb-s">已屏蔽 <b>' + list.length + '</b> 个卖家（按最近屏蔽时间排在前面）—— 勾选想放出来的，点下面的按钮解除（解除后当初撤掉的商品会原样回到列表，且自动屏蔽不再重复拉黑）</div>'
          + '<div class="sb-qrow"><input type="text" class="sb-q2" placeholder="按昵称或屏蔽原因筛选这 ' + list.length + ' 个已屏蔽卖家…"><span class="sb-qcnt2"></span></div>'
          + '<div class="sb-list">' + rows + '</div>'
          + '<div class="sb-act"><button class="sb-btn" id="__scan_sb_un_all">全选</button>'
          + '<button class="sb-btn" id="__scan_sb_un_none">全不选</button>'
          + '<button class="sb-btn sb-ok" id="__scan_sb_un">解除勾选的</button>'
          + '<button class="sb-btn" id="__scan_sb_back">返回候选</button>'
          + '<span class="sb-blocked" id="__scan_sb_un_cnt"></span></div>';
        /* 全选 / 全不选只作用于名单页；旁边实时显示「已勾选 N / 总数」，
           一次全勾 = 一次放回上百条货，点「解除勾选的」之前能看清到底要放多少。 */
        var unBoxes = function () { return blockedPage.querySelectorAll('.sb-list input[type=checkbox]'); };
        var unCnt = document.getElementById('__scan_sb_un_cnt');
        var unRefresh = function () {
          var n = 0;
          unBoxes().forEach(function (c) { if (c.checked) n++; });
          if (unCnt) unCnt.textContent = n ? ('已勾选 ' + n + ' / ' + list.length) : ('共 ' + list.length + ' 个，未勾选');
        };
        unBoxes().forEach(function (c) { c.onchange = unRefresh; });
        unRefresh();
        /* 名单页也支持按昵称筛 —— 屏蔽久了想找某个人，翻 150 行太累 */
        var q2 = blockedPage.querySelector('.sb-q2');
        if (q2) q2.oninput = function () {
          var q = String(q2.value || '').trim().toLowerCase();
          var n = 0;
          blockedPage.querySelectorAll('.sb-list .sb-item').forEach(function (it) {
            var nm = String(it.getAttribute('data-sbnm') || '').toLowerCase();
            var hit = !q || nm.indexOf(q) >= 0;
            if (hit) { it.classList.remove('hide'); n++; } else { it.classList.add('hide'); }
          });
          var c2 = blockedPage.querySelector('.sb-qcnt2');
          if (c2) c2.textContent = q ? ('匹配 ' + n + ' 个') : '';
        };
        var btnUnAll = document.getElementById('__scan_sb_un_all');
        var btnUnNone = document.getElementById('__scan_sb_un_none');
        var unVisible = function (c) { var it = c.closest('.sb-item'); return !it || !it.classList.contains('hide'); };
        /* 「全选」只勾当前搜索可见的项，避免筛出一个卖家后点全选却误放整份名单 */
        if (btnUnAll) btnUnAll.onclick = function () { unBoxes().forEach(function (c) { if (unVisible(c)) c.checked = true; }); unRefresh(); };
        if (btnUnNone) btnUnNone.onclick = function () { unBoxes().forEach(function (c) { c.checked = false; }); unRefresh(); };
        document.getElementById('__scan_sb_un').onclick = function () {
          var picked = [];
          blockedPage.querySelectorAll('.sb-list input[type=checkbox]:checked').forEach(function (c) { picked.push(c.value); });
          if (!picked.length) { toast('先勾选要解除的卖家'); return; }
          /* 勾得多先问一句 —— 全选一键解除等于一次放回几百条货，手滑点错列表会被瞬间冲满 */
          if (picked.length > 5 && !confirm('要解除 ' + picked.length + ' 个卖家的屏蔽？\n\n'
              + '当初被撤掉的商品会原样回到列表，商品多的话列表会一下子变很长。\n'
              + '如果只是想找回几个疑似误伤的，建议先「全不选」，再逐个勾。')) return;
          var btnUn = document.getElementById('__scan_sb_un');
          if (btnUn) { btnUn.disabled = true; btnUn.textContent = '解除中…'; }
          fetch('/__scan/sellerblock', { method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ unblock: picked }) })
            .then(function (r) { return r.json(); })
            .then(function (j) {
              if (j && j.ok) {
                var msg = '已解除 ' + (j.removed || 0) + ' 个卖家';
                if (j.restored) msg += '，放回 ' + j.restored + ' 条商品';
                if (j.keptBack) msg += '（列表已满，' + j.keptBack + ' 条留在名单里下次再放）';
                toast(msg);
              } else { toast('解除失败'); }
              loadHits();
            })
            .catch(function (e2) {
              if (btnUn) { btnUn.disabled = false; btnUn.textContent = '解除勾选的'; }
              toast('解除失败：' + e2.message);
            });
        };
        document.getElementById('__scan_sb_back').onclick = sbShowCand;
        /* 名单里也有「看主页」—— 屏蔽错了要先看一眼才好决定放不放 */
        wireLookBtns(blockedPage);
      }).catch(function (e2) {
        blockedPage.innerHTML = '<div class="sb-s">读取名单失败：' + esc(String((e2 && e2.message) || e2)) + '</div>'
          + '<div class="sb-act"><button class="sb-btn" id="__scan_sb_back">返回候选</button></div>';
        var bk1 = document.getElementById('__scan_sb_back');
        if (bk1) bk1.onclick = sbShowCand;
      });
    };
    if (btnGo) btnGo.onclick = function () {
      var picked = [], names = [];
      bar.querySelectorAll('.sb-list input[type=checkbox]:checked').forEach(function (c) {
        picked.push(c.value); names.push(c.getAttribute('data-name') || '');
      });
      if (!picked.length) { toast('先勾选要屏蔽的卖家'); return; }
      btnGo.disabled = true; btnGo.textContent = '屏蔽中…';
      sellerBlockPost(picked, names).then(function (j) {
        btnGo.disabled = false;
        if (j && j.ok) toast('已屏蔽 ' + (j.added || 0) + ' 个卖家，撤掉 ' + (j.dropped || 0) + ' 条历史记录');
        else toast('屏蔽失败');
        loadHits();
      }).catch(function (e) { btnGo.disabled = false; toast('屏蔽失败：' + e.message); });
    };
  }
  /* ---------- 卖家主页预览（「看主页」）----------
     为什么要有：第三路信号是"主页 ≥ 40 件在售 或 简介像商家"自动判的，
     只看数字就屏蔽容易误伤（有人搬家清仓也会挂几十件）。
     所以给一个按钮，把「这个号到底在卖什么」摊开给用户看。

     数据来源是程序自己已经抓到的货（/__scan/sellerpage 返回 JSON），
     不去访问闲鱼 —— 直接开卖家主页必弹 baxia 滑块验证，替用户拖滑块等于拿账号去赌。
     好处：零风控、零等待、点开立刻能看；局限：只包含"进过你筛选条件"的那部分，
     看完整主页要点标题栏的「在闲鱼打开」（那时是你自己浏览器，你自己过滑块）。 */
  function spEnsureBox() {
    var box = document.getElementById('__scan_spm');
    if (box) return box;
    /* 背景遮罩：不加的话弹层周围还是商品列表，看着乱、也容易点错后面的按钮 */
    var bg = document.createElement('div');
    bg.id = '__scan_spm_bg';
    document.body.appendChild(bg);
    box = document.createElement('div');
    box.id = '__scan_spm';
    box.innerHTML = '<div class="sp-h"><div class="t" id="__scan_spm_t">卖家</div>'
      + '<div class="m" id="__scan_spm_m"></div>'
      + '<button id="__scan_spm_go">在闲鱼打开</button>'
      + '<button id="__scan_spm_x">关闭</button></div>'
      + '<div class="sp-b" id="__scan_spm_b"></div>'
      + '<div class="sp-tip">这里列的是<b>本程序抓到过的</b>这个卖家的商品（他可能还有更多没进你的筛选条件）。'
      + '判断方法：一堆同型号、价格成阶梯、标题模板化 → 商贩；只有一两件、什么都有点、像家里清出来的 → 个人。'
      + '看错了可以在「查看/解除屏蔽名单」里放出来，记录会原样恢复。</div>';
    document.body.appendChild(box);
    var bgl = document.getElementById('__scan_spm_bg');
    var closeAll = function () { box.classList.remove('on'); if (bgl) bgl.classList.remove('on'); };
    box.querySelector('#__scan_spm_x').onclick = closeAll;
    if (bgl) bgl.onclick = closeAll;
    box.__close = closeAll;
    return box;
  }
  function spOpen(sid, name) {
    var box = spEnsureBox();
    var tEl = box.querySelector('#__scan_spm_t');
    var mEl = box.querySelector('#__scan_spm_m');
    var bEl = box.querySelector('#__scan_spm_b');
    var goEl = box.querySelector('#__scan_spm_go');
    tEl.textContent = name || ('卖家 ' + String(sid || '').slice(0, 10));
    mEl.textContent = '';
    box.classList.add('on');
    var bgl = document.getElementById('__scan_spm_bg');
    if (bgl) bgl.classList.add('on');
    bEl.className = 'sp-b';
    bEl.innerHTML = '<div class="sp-load"><div class="sp-sp"></div><div>正在整理这个卖家的商品…</div></div>';
    /* 在闲鱼打开：直链，用户自己浏览器里过滑块，能看到完整主页 */
    goEl.onclick = function () {
      var u = sid ? ('https://www.goofish.com/personal?userId=' + encodeURIComponent(sid))
        : ('https://www.goofish.com/search?q=' + encodeURIComponent(name || ''));
      window.open(u, '_blank', 'noopener');
    };
    var q = '/__scan/sellerpage?t=' + Date.now()
      + (sid ? ('&sid=' + encodeURIComponent(sid)) : '')
      + (name ? ('&name=' + encodeURIComponent(name)) : '');
    fetch(q).then(function (r) { return r.json(); }).then(function (d) {
      if (!d || !d.ok) throw new Error((d && d.error) || '取不到这个卖家的数据');
      var shop = d.shop || null;
      var h = [];
      /* --- 头部统计 --- */
      h.push('<div class="sp-sum">');
      if (shop && shop.items != null) h.push('<span class="k">主页在售</span><b>' + shop.items + ' 件</b>');
      else h.push('<span class="k">主页在售</span><b class="na">还没抓到</b>');
      h.push('<span class="k">我们抓到</span><b>' + (d.count || 0) + ' 条</b>');
      if (d.priceMin != null) h.push('<span class="k">价格区间</span><b>¥' + d.priceMin + ' – ¥' + d.priceMax + '</b>');
      if (shop && shop.rates != null) h.push('<span class="k">评价</span><b>' + shop.rates + ' 条</b>');
      if (shop && shop.lvl) h.push('<span class="k">等级</span><b>' + esc(String(shop.lvl)) + '</b>');
      if (shop && shop.bq === 'licensedOperation') h.push('<span class="tag-warn">持证经营</span>');
      else if (shop && shop.bq === 'selfEmployed') h.push('<span class="tag-warn">个体工商户</span>');
      else if (shop && shop.bq) h.push('<span class="tag-warn">平台认证商户</span>');
      if (d.blocked) h.push('<span class="tag-bad">已在屏蔽名单</span>');
      h.push('</div>');
      /* --- 简介 --- */
      if (shop && shop.intro) {
        h.push('<div class="sp-intro"><span class="k">卖家简介</span>' + esc(shop.intro) + '</div>');
      }
      /* --- 商品卡片墙 --- */
      var list = d.items || [];
      if (!list.length) {
        h.push('<div class="sp-err">这个卖家的商品，一条都没进过你的筛选条件。<br>'
          + '所以看不到内容 —— 点上方的「在闲鱼打开」用自己浏览器看完整主页。</div>');
      } else {
        h.push('<div class="sp-grid">');
        list.forEach(function (x) {
          var url = safeHttpUrl(x.url || (x.itemId ? ('https://www.goofish.com/item?id=' + encodeURIComponent(x.itemId)) : ''));
          h.push('<a class="sp-card" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">'
            + '<div class="ph">' + (x.pic ? '<img loading="lazy" src="' + esc(x.pic) + '" alt="">' : '') + '</div>'
            + '<div class="tt" title="' + esc(x.title || '') + '">' + esc(x.title || '') + '</div>'
            + '<div class="pp"><b>' + esc(x.priceText || (x.price != null ? ('¥' + x.price) : '面议')) + '</b>'
            + (x.area ? '<span class="ar">' + esc(x.area) + '</span>' : '') + '</div>'
            + '<div class="tm">' + spTime(x.publishTime) + '</div></a>');
        });
        h.push('</div>');
        if ((d.count || 0) > list.length) {
          h.push('<div class="sp-more">只显示最新 ' + list.length + ' 条，共 ' + d.count + ' 条</div>');
        }
      }
      bEl.className = 'sp-b';
      bEl.innerHTML = h.join('');
      mEl.textContent = (d.count || 0) + ' 条';
    }).catch(function (e) {
      bEl.className = 'sp-b';
      bEl.innerHTML = '<div class="sp-err">取不到数据：' + esc(String(e && e.message || e)) + '<br><br>'
        + '这多半是监控进程刚重启还没准备好，稍等再点一次。<br>'
        + '也可以点上面的「在闲鱼打开」用自己浏览器直接看。</div>';
    });
  }
  function wireLookBtns(root) {
    (root || document).querySelectorAll('.sb-look').forEach(function (b) {
      if (b.__wired) return; b.__wired = 1;
      b.onclick = function (e) {
        /* 按钮在 label 里，不拦冒泡会顺手把勾选框切换掉（用户只是想看一眼，不想改勾选） */
        if (e) { e.preventDefault(); e.stopPropagation(); }
        spOpen(b.getAttribute('data-look'), b.getAttribute('data-lookname') || '');
        return false;
      };
      /* mousedown 也得拦：label 的勾选是 mousedown/click 阶段转发到 input 的 */
      b.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    });
  }

    return {
      SB_OPEN_KEY: SB_OPEN_KEY,
      SB_SEEN_KEY: SB_SEEN_KEY,
      sbLSGet: sbLSGet,
      sbLSSet: sbLSSet,
      sellerBlockPost: sellerBlockPost,
      sbShowCand: sbShowCand,
      wireSellerBar: wireSellerBar,
      spEnsureBox: spEnsureBox,
      spOpen: spOpen,
      wireLookBtns: wireLookBtns
    };
  };
})(typeof window !== 'undefined' ? window : globalThis);
