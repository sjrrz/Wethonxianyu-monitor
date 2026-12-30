'use strict';
/* ============================================================================
 * src/server.cjs —— 本地 59288 面板 HTTP 服务、/__scan/* 接口与跨站安全护栏
 * ----------------------------------------------------------------------------
 * 从 monitor.cjs 纯搬家拆出（逻辑与原版 100% 一致），支持独立端口集成测试。
 * ========================================================================== */

const fs = require("fs");
const path = require("path");
const http = require("http");

function readBody(req,maxBytes){
  const cap=Number(maxBytes)||4*1024*1024;
  return new Promise(function(resolve,reject){
    const c=[]; let total=0, done=false;
    const fin=function(err,val){ if(done) return; done=true; if(err) reject(err); else resolve(val); };
    req.on("data",function(d){
      if(done) return;
      total+=d.length;
      if(total>cap){
        fin(new Error("请求体过大"));
        try{ req.destroy(); }catch(e){}
        return;
      }
      c.push(d);
    });
    req.on("end",function(){ fin(null,Buffer.concat(c).toString("utf8")); });
    req.on("error",function(e){ fin(e); });
  });
}
/* 【2026-11-29 本地接口防跨站/DNS重绑定】
   只允许本机 Host（127.0.0.1 / localhost / [::1]），拦截外部网页带非本地 Origin 或
   Sec-Fetch-Site: cross-site 发往 /__scan/* 的请求。托盘/PowerShell/本机浏览器面板完全无感放行。 */
function localReqAllowed(req,port){
  const u=req.url||"/";
  const host=String((req.headers&&req.headers.host)||"").trim().toLowerCase();
  if(host){
    let hn=host;
    if(hn.startsWith("[")){
      const i=hn.indexOf("]");
      hn=(i>=0)?hn.slice(0,i+1):hn;
    }else{
      hn=hn.split(":")[0];
    }
    if(hn!=="127.0.0.1"&&hn!=="localhost"&&hn!=="[::1]") return "非法 Host 来源";
  }
  const origin=String((req.headers&&req.headers.origin)||"").trim().toLowerCase();
  if(origin){
    const okOrigins=[
      "http://127.0.0.1:"+port,
      "http://localhost:"+port,
      "http://[::1]:"+port
    ];
    if(Number(port)===80) okOrigins.push("http://127.0.0.1","http://localhost","http://[::1]");
    if(okOrigins.indexOf(origin)<0) return "拒绝跨站 Origin 请求";
  }
  const sfs=String((req.headers&&req.headers["sec-fetch-site"])||"").trim().toLowerCase();
  if(sfs==="cross-site"&&(u.startsWith("/__scan/")||req.method!=="GET")) return "拒绝跨站访问本地监控接口";
  return "";
}
function requirePost(req,res){
  if(req.method==="POST") return true;
  res.writeHead(405,{"content-type":"application/json; charset=utf-8","cache-control":"no-store","allow":"POST"});
  res.end(JSON.stringify({ok:false,error:"method not allowed; use POST"}));
  return false;
}

/* 【修 BUG-Q：端口冲突时误杀自己的浏览器】
   启动序列原来是 `startProxy(); await ensurePage();` —— listen 是异步的，
   所以第二个实例会在"端口已被占用"这件事被判定之前，就先把 chromium 拉起来了。
   随后 EADDRINUSE 分支 `process.exit(2)` 把这个刚起来的 chromium(以及共享的
   data\browser-profile 配置锁) 一起带走，日志里表现为
     `预热失败(稍后重试): browserType.launchPersistentContext: Target page, context or browser has been closed`
     `→ 取数浏览器已断开`
   而用户其实是双击了第二次图标 —— 他什么都没做错，只是被自己的第二个实例打断了。

   现在 startProxy 返回 Promise<boolean>：true = 端口就绪可以继续开浏览器；
   false = 已经有实例在跑，本实例连浏览器都不要碰，直接等退出。 */

function createServer(deps) {
  const {
    ROOT, DATA, CFGF, HITSF, COOKIEF, INJECT, FAVICON, ICONPNG, PW,
    ABOUT, CATALOG, bootAt,
    cfg, freshInfo, bstate, throttle, seen, descCache,
    sellerBlocklist, sellerProfiles, deepState, __seedPending,
    chromium, notifyLayer, priceMemory,
    rt,
    log, writeJSON, hitFoundMs, nap, withPageLock,
    callSearch, checkLogin, clearBrowserCookies, ensurePage, filterTreeLoad,
    getWordHits, holdSet, localFilter, dropStatsLine, resetDropStats,
    snapshotWordHits, restoreWordHits, setSellerBlockSilent,
    loginSessClose, loginSessFinish, loginSessQr,
    clearStaleLoginErrors = () => 0,
    mergeNotifyConfig, notifyConfigForPanel, notify, notifyRetryLoad,
    rebaselineNow, scheduleHitsWrite, shutdown, sigOfTask,
    sellerBlockAdd, sellerBlockClearHidden, sellerBlockDel, sellerBlockSave,
    sellerBlocked, sellerPreviewOf, updateSellerSuspects
  } = deps;

  let _srv = null;
  function startProxy(){
    const port=(cfg.port===0?0:(cfg.port||59288));
    return new Promise(function(resolvePort){
      const srv=http.createServer(async(req,res)=>{
      const u=req.url||"/";
      const actualPort=(srv.address&&srv.address()&&srv.address().port)||port;
      const __deny=localReqAllowed(req,actualPort);
      if(__deny){
        res.writeHead(403,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
        return res.end(JSON.stringify({ok:false,error:__deny}));
      }
      if(u.startsWith("/__scan/inject.js")){
        let b="/*missing*/"; try{b=fs.readFileSync(INJECT,"utf8")}catch(e){}
        res.writeHead(200,{"content-type":"application/javascript; charset=utf-8","cache-control":"no-store"}); return res.end(b);
      }
      if(u==="/__scan/style.css"||u.startsWith("/__scan/style.css?")){
        let b=""; try{b=fs.readFileSync(path.join(ROOT,"panel","style.css"),"utf8")}catch(e){}
        if(!b){ res.writeHead(404,{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"}); return res.end("missing style.css"); }
        res.writeHead(200,{"content-type":"text/css; charset=utf-8","cache-control":"no-store"}); return res.end(b);
      }
      if(u.startsWith("/__scan/panel/")){
        const seg=u.slice("/__scan/panel/".length).split("?")[0];
        if(!/^[a-z0-9_-]+\.js$/.test(seg)){
          res.writeHead(404,{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"}); return res.end("invalid panel script");
        }
        const fp=path.join(ROOT,"panel",seg);
        let b=null; try{ b=fs.readFileSync(fp,"utf8"); }catch(e){}
        if(b==null){ res.writeHead(404,{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"}); return res.end("missing panel script"); }
        res.writeHead(200,{"content-type":"application/javascript; charset=utf-8","cache-control":"no-store"}); return res.end(b);
      }
      /* 网页图标：/favicon.ico、/__scan/favicon.ico 走 favicon.ico；/icon.png 走 icon-web.png（192×192）。
         浏览器默认去根路径要 /favicon.ico（取不到就是白纸标签），
         Chrome/Edge 更认 png，index.html 里两种都声明了，所以这里两种都得能取。
         缓存给 1 天：图标不会天天换，没必要每次刷新都重新拉。 */
      if(u==="/favicon.ico"||u.startsWith("/favicon.ico?")||u.startsWith("/__scan/favicon")||u==="/icon.png"||u.startsWith("/icon.png?")){
        const isPng=(u.indexOf(".png")>0);
        const fp=isPng?ICONPNG:FAVICON;
        let b=null; try{ b=fs.readFileSync(fp); }catch(e){}
        if(!b){ res.writeHead(404,{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"}); return res.end("no icon"); }
        res.writeHead(200,{"content-type":(isPng?"image/png":"image/x-icon"),"content-length":b.length,"cache-control":"public, max-age=86400"});
        return res.end(b);
      }
      if(u.startsWith("/__scan/catalog")){
        res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
        return res.end(JSON.stringify(CATALOG));
      }
      if(u.startsWith("/__scan/filtertree")){
        /* 【cpvFilters 动态筛选 2026-11-04】按关键词返回官方筛选项。
           有缓存直接给；没有就做一次单页只读搜索拿 tabList（callSearch 不写 hits/seen/word-hits、不推送）。
           面板只在关键词变化或手动点「拉取」时调，零额外常驻请求。 */
        try{
          filterTreeLoad();
          const dq=new URLSearchParams((u.split("?")[1]||""));
          const kw=String(dq.get("keyword")||"").trim();
          const key=kw.toLowerCase();
          if(!kw){
            res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
            return res.end(JSON.stringify({ok:true,keyword:"",groups:[],fromCache:true}));
          }
          if(bstate.filterTreeCache[key]){
            res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
            return res.end(JSON.stringify({ok:true,keyword:kw,groups:bstate.filterTreeCache[key],fromCache:true,holdOnce:!!rt.holdOn}));
          }
          /* 【筛选项缓存只读 2026-11-04】cacheOnly=1 时只回缓存，绝不触网。
             用途：面板刷新后要把「已保存的筛选项」重新画出来 —— 这时候不该为了一次渲染
             就去打一页搜索。没有缓存就老实回空，让用户自己点「拉取筛选项」。 */
          if(String(dq.get("cacheOnly")||"")==="1"){
            res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
            return res.end(JSON.stringify({ok:true,keyword:kw,cacheOnly:true,groups:[],fromCache:false,msg:"缓存里还没有这个词的筛选项"}));
          }
          const base=(cfg.tasks||[]).find(function(t){return t.enabled!==false;})||(cfg.tasks||[])[0]||{keyword:""};
          const task=Object.assign({},base,{keyword:kw});
          /* 【待命期拉筛选项 2026-11-05 修正】
             11-04 这里原本是「待命中且无缓存 → 直接拒绝」，想法是守住「待命不动网」。
             但真实工作流是「先配好筛选条件 → 再点开始监控」，而配条件时关键词往往是新词、
             缓存里没有 ⇒ 用户永远拉不到筛选项，等于把配置流程卡死。这是守过头了。
             现在的做法：待命期间也放行，但明确限定为「一次性」——
             每调一次只发 1 个 request（下面是 callSearch(task,1)），拿完 tabList 立刻返回，
             不进扫描循环、不写 hits/seen/word-hits、不推送。
             为了不让人误以为已经开始扫了，日志单独记一行，返回里带 holdOnce 标记。 */
          const holdOnce=!!rt.holdOn;
          if(holdOnce){
            log("[筛选项] 待命期一次性拉取（关键词："+kw+"）—— 只发 1 个请求，不进扫描循环");
          }
          await withPageLock("filtertree",function(){ return callSearch(task,1); });
          const groups=bstate.filterTreeCache[key]||[];
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:true,keyword:kw,groups:groups,fromCache:false,holdOnce:holdOnce}));
        }catch(e){
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:false,error:String(e.message||e),groups:[]}));
        }
      }
      if(u.startsWith("/__scan/filtercache")){
        /* 【筛选项缓存快照 2026-11-04】一次把所有已缓存的官方筛选项给面板。
           面板刷新后用它把「已保存但界面上看不见」的筛选项重新画出来，避免用户
           以为筛选项丢了、或者顺手点保存把它们清空。只读，零请求。 */
        filterTreeLoad();
        res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
        const out={};
        Object.keys(bstate.filterTreeCache).forEach(function(k){ out[k]=bstate.filterTreeCache[k]; });
        return res.end(JSON.stringify({ok:true,count:Object.keys(out).length,trees:out}));
      }
  
      if(u.startsWith("/__scan/wordstats")){
        /* 屏蔽词命中统计：{"标题|壳":{count,lastAt}, "内容|进水":{...}} */
        res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
        return res.end(JSON.stringify({ok:true,stats:getWordHits()}));
      }
      /* ===== 推送自检：POST /__scan/notifytest =====
         面板上每个渠道后面有个「测试」按钮。不发真货，发一条样例消息，
         返回每个渠道的真实成败与错误原文。
         为什么不走 notify()：notify() 会顺手更新价格记忆、标已通知分数，
         测试消息污染了真实数据，以后真降价会被当成"已经推过"而静默掉。 */
      if(u.startsWith("/__scan/notifytest")){
        try{
          const body=await readBody(req);
          const q=body?JSON.parse(body):{};
          /* 支持只测单个渠道（chan），也支持测全部已启用渠道 */
          const probe={ enabled:true, channels:{} };        const cur=notifyLayer.normalizeConfig(cfg.notify||{});
          const wanted=q.chan?String(q.chan):null;
          Object.keys(cur.channels).forEach(function(k){
            if(wanted&&k!==wanted) return;
            probe.channels[k]=Object.assign({}, cur.channels[k], { enabled: (k==="log")?false:true });
          });
          if(wanted&&!probe.channels[wanted]){
            res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
            return res.end(JSON.stringify({ok:false,msg:"未知渠道: "+wanted}));
          }
          const ncfg=notifyLayer.normalizeConfig(probe);
          /* __test 标记：notify.cjs 里 sendOne 见到它就不计"累计成功/失败"。
             否则用户每点一次测试，面板统计就 +1，会误以为真实推送早就通了。 */
          ncfg.__test=true;
          const msg=notifyLayer.buildMessage([{
            itemId:"TEST-0",
            priceText:"¥1234",
            title:"这是一条测试消息，收到说明推送配置正确",
            area:"测试地区",
            seller:"测试卖家",
            sellerRate:"99%",
            publishAt:new Date().toLocaleString("zh-CN"),
            url:"https://www.goofish.com/"
          }], { head:"闲鱼扫货 推送测试" });
          const results=await notifyLayer.send(msg, ncfg);
          const real=results.filter(function(r){ return r.channel!=="log"; });
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({
            ok: real.length?real.every(function(r){ return r.ok; }):false,
            empty: real.length===0,
            msg: real.length? null : "没有启用任何渠道：先在下面勾上渠道并填好地址/密钥，保存后再测",
            results: results.map(function(r){ return {channel:r.channel, ok:r.ok, sent:r.sent, failed:r.failed, errors:(r.errors||[]).map(function(e){ return String(e).slice(0,200); })}; })
          }));
        }catch(e){
          res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,msg:"测试失败: "+String(e.message||e).slice(0,200)}));
        }
      }
      /* ===== 推送判定演练：POST /__scan/notifydry =====
         用途：不等真的抓到货，先验证"降价重推 / 分数抑制"整条链是否符合预期。
         body {price, prevPrice?} 可以只发一次，也可以连续发几次看判定变化。
         为什么需要这个：降价重推要靠 price-memory 的历史价，用户不可能为了测试
         去等某个商品真降价；以前只能读日志猜。这里用 dryRun 走真实的
         observe → satisfaction → shouldNotify，但**不落盘、不真发**。 */
      if(u.startsWith("/__scan/notifydry")){
        try{
          const body=await readBody(req);
          const q=body?JSON.parse(body):{};
          const ncfg=notifyLayer.normalizeConfig(cfg.notify||{});
          const task=(cfg.tasks||[]).find(function(t){ return String(t.name)===String(q.task); })||(cfg.tasks||[])[0]||{};
          const sample={
            itemId:String(q.itemId||"DRYRUN-1"),
            title:String(q.title||"演练用商品"),
            price:Number(q.price)||1000,
            priceText:"¥"+(Number(q.price)||1000),
            sellerRate:String(q.sellerRate||"99%"),
            sellerDeals:Number(q.sellerDeals)||120,
            ageMinutes:Number(q.ageMinutes!=null?q.ageMinutes:120),
            area:String(q.area||"演练地区"),
            url:"https://www.goofish.com/"
          };
          /* dryRun 版 observe：只算不写。price-memory 没有 dryRun 参数，
             所以这里自己复刻判定逻辑，避免污染真实价格记忆。 */
          const pm=priceMemory.get(sample.itemId);
          const prev=pm?Number(pm.last):null;
          const first=pm?Number(pm.first):null;
          const dropPct=(prev!=null&&prev>0&&sample.price<prev)?((prev-sample.price)/prev):0;
          const isNew=!pm;
          const score=priceMemory.satisfaction(sample, task, {
            freshMaxAgeHours: cfg.freshMaxAgeHours,
            dropPct: dropPct
          });
          const isRenotify=!isNew&&prev!=null&&sample.price<prev;
          const dropEnough=dropPct>=ncfg.priceDropPct;
          const ren=isRenotify&&(dropEnough||ncfg.priceDropNotify===false);
          const verdict=notifyLayer.shouldNotify(
            Object.assign({}, sample, {__isRenotify:ren}),
            score,
            {onlyIncreaseRenotify: ncfg.onlyIncreaseRenotify}
          );
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({
            ok:true,
            memory: pm ? {first:first, last:prev, low:Number(pm.low), notifiedScore:pm.notifiedScore} : null,
            input: {price:sample.price, sellerRate:sample.sellerRate, ageMinutes:sample.ageMinutes, task:String(q.task||task.name||"")},
            computed: {
              isNew:isNew,
              prevPrice:prev,
              dropPct:Number((dropPct*100).toFixed(2)),
              dropThreshold:Number((ncfg.priceDropPct*100).toFixed(2)),
              dropEnough:dropEnough,
              isRenotify:ren,
              satisfaction:Number(score.toFixed(1)),
              verdict:verdict
            },
            note:"dry-run：只读价格记忆、不写入、不发送。想造历史价请先让它真抓一轮。"
          }));
        }catch(e){
          res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,msg:"演练失败: "+String(e.message||e).slice(0,200)}));
        }
      }
      /* ===== 推送历史：GET /__scan/notifyhist =====
         读 data/notify-history.jsonl 的最后 N 条，让用户能看到"哪条发了、哪条失败了、为什么"。 */
      if(u.startsWith("/__scan/notifyhist")){
        try{
          const lines=[];
          try{
            const txt=fs.readFileSync(notifyLayer.paths.HISTF,"utf8");
            const arr=txt.split(/\r?\n/).filter(Boolean);
            arr.slice(-200).forEach(function(s){ try{ lines.push(JSON.parse(s)); }catch(e){} });
          }catch(e){}
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:true,stats:notifyLayer.getStats(),priceMemoryCount:priceMemory.count(),items:lines.reverse()}));
        }catch(e){
          res.writeHead(500,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:String(e.message).slice(0,200)}));
        }
      }
      /* ===== 自动商贩屏蔽：查询候选 / 加入名单 / 移出名单 =====
         名单单独存 data\seller-blocklist.json（键是 seller_id），
         不动 sellerBlockWords、不动 sigOfTask → 屏蔽当场生效，不清库、不重翻基线。 */
      if(u.startsWith("/__scan/sellerblock")){
        if(req.method==="GET"){
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:true,on:!!cfg.autoBlockSellers,min:Math.max(2,Number(cfg.autoBlockMinCount||5)),
            days:Math.max(1,Number(cfg.autoBlockWindowDays||7)),byName:cfg.autoBlockByName!==false,byDeals:!!cfg.autoBlockByDeals,
            byShop:cfg.autoBlockByShop!==false,hardShops:cfg.autoBlockHardShops!==false,minItems:Math.max(1,Number(cfg.autoBlockMinItems||40)),shopProbed:Object.keys(sellerProfiles).length,
            blocked:Object.keys(sellerBlocklist).map(function(k){ const e=sellerBlocklist[k]; return {sellerId:k,name:e.name||"",rate:e.rate||"",deals:e.deals||0,at:e.at,why:e.why||"",auto:!!e.auto}; }),
            suspects:(freshInfo.sellerSuspects||[]).map(function(s){ return {sellerId:s.sellerId,name:s.name,count:s.count,rate:s.rate,deals:s.deals,newest:s.newest,blocked:!!s.blocked,why:s.why||"",
              shopItems:s.shopItems,shopIntro:s.shopIntro||"",shopLvl:s.shopLvl||"",shopBq:s.shopBq||""}; })}));
        }
        try{
          const body=await readBody(req);
          const q=body?JSON.parse(body):{};
          if(Array.isArray(q.block)&&q.block.length){
            /* 支持三种提交：{sellerId,name,...}（来自 suspects）、纯字符串 sellerId、卡片按钮的 nick: 兜底键 */
            const src=(freshInfo.sellerSuspects||[]);
            const pick=q.block.map(function(x){
              if(typeof x==="string") return x;
              const f=src.find(function(s){ return s.sellerId===x.sellerId; });
              return f||{sellerId:x.sellerId,name:x.name||"",rate:x.rate||"",deals:x.deals||0};
            });
            sellerBlockAdd(pick);
            /* 已入库的历史记录当场按名单撤掉，但**先存进名单条目里**（hidden 数组）——
               这样解除屏蔽时能把货原样放回列表，用户说"有些也是好的商贩"，
               一撤就永久消失的话，解屏等于白解。 */
            let dropped=0;
            const keep=[];
            rt.hits.forEach(function(h){
              const bl=sellerBlocked(h);
              if(bl){
                dropped++;
                if(!Array.isArray(bl.hidden)) bl.hidden=[];
                bl.hidden.push(h);
                return;
              }
              keep.push(h);
            });
            rt.hits=keep;
            if(dropped) log("🚫 卖家屏蔽名单生效：撤掉 "+dropped+" 条历史记录（已存入名单，解除屏蔽可原样恢复）");
            writeJSON(HITSF,rt.hits); sellerBlockSave();
            res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
            return res.end(JSON.stringify({ok:true,added:q.block.length,dropped:dropped}));
          }
          if(Array.isArray(q.unblock)&&q.unblock.length){
            /* 解除屏蔽：把当初存在名单条目 hidden 里的记录放回列表。
               必须先读 hidden 再删键（sellerBlockDel 会 delete 整个条目）。 */
            const back=[];
            q.unblock.forEach(function(id){
              const e=sellerBlocklist[id];
              if(!e) return;
              (e.hidden||[]).forEach(function(h){ back.push(h); });
            });
            sellerBlockDel(q.unblock);
            let restored=0, keptBack=0;
            if(back.length){
              const have={}; rt.hits.forEach(function(h){ have[h.itemId]=1; });
              const add=[];
              back.forEach(function(h){
                if(!h||!h.itemId||have[h.itemId]) return;
                have[h.itemId]=1; add.push(h);
              });
              /* 以前是 hits=hits.concat(add).slice(0,3000); restored=add.length;
                 两个问题：① slice 会把超出 3000 的记录直接丢掉，永久消失；
                 ② restored 报的是 add.length 而不是真正落库的条数，面板说"恢复 800"
                 实际只回 500，另 300 条静默没了。
                 现在：先算还剩多少位置，只放能放下的，放不下的原样留在名单的 hidden 里
                 等下次解屏（或记录被清理出空间）再放；restored 报真实条数。 */
              const room=Math.max(0,3000-rt.hits.length);
              if(add.length<=room){
                rt.hits=rt.hits.concat(add);
                restored=add.length;
              }else{
                const take=add.slice(0,room);
                const left=add.slice(room);
                rt.hits=rt.hits.concat(take);
                restored=take.length;
                keptBack=left.length;
                /* 放不下的按卖家塞回各自条目的 hidden，保证下次解屏还能捞回来 */
                const byId={};
                q.unblock.forEach(function(id){ const e=sellerBlocklist[id]; if(e) byId[id]=e; });
                left.forEach(function(h){
                  const sid=h.sellerId;
                  let owner=byId[sid];
                  if(!owner){
                    for(const id in byId){ if(byId[id].name===h.seller){ owner=byId[id]; break; } }
                  }
                  if(owner){ if(!Array.isArray(owner.hidden)) owner.hidden=[]; owner.hidden.push(h); }
                });
                log("解除屏蔽：列表已满（上限 3000），本次放回 "+restored+" 条，"+keptBack+" 条留在名单里下次再放");
              }
            }
            sellerBlockSave();
            if(restored) log("✅ 解除屏蔽：恢复 "+restored+" 条历史记录回列表");
            writeJSON(HITSF,rt.hits);
            res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
            return res.end(JSON.stringify({ok:true,removed:q.unblock.length,restored:restored,keptBack:keptBack}));
          }
          res.writeHead(400,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:"缺 block 或 unblock 数组"}));
        }catch(e){
          res.writeHead(400,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:e.message}));
        }
      }
      /* ===== 卖家主页预览（面板「看主页」按钮）=====
         给「怕误判屏蔽」用的：第三路信号只看数字（主页 75 件在售），
         看不到这个号到底在卖什么。这里把真主页拍成整页长图，用户自己一眼判断。
         返回 JSON（该卖家在本程序里的商品清单 + 主页统计），前端拼卡片墙显示。 */
      if(u.startsWith("/__scan/sellerpage")){
        const qs=(u.split("?")[1]||"");
        const mm=/[?&]sid=([^&]*)/.exec("?"+qs);
        const mn=/[?&]name=([^&]*)/.exec("?"+qs);
        let sid="", nm="";
        try{ sid=decodeURIComponent(mm?mm[1]:""); }catch(e){ sid=mm?mm[1]:""; }
        try{ nm=decodeURIComponent(mn?mn[1]:""); }catch(e){ nm=mn?mn[1]:""; }
        if(!sid&&!nm){
          res.writeHead(400,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:false,error:"缺少 sid 或 name 参数"}));
        }
        try{
          const r=sellerPreviewOf(sid,nm);
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify(r));
        }catch(e){
          log("卖家主页预览失败: "+String(e&&e.message).slice(0,120));
          res.writeHead(500,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:false,error:String(e&&e.message||e).slice(0,180)}));
        }
      }
      if(u.startsWith("/__scan/config")){
        if(req.method==="POST"){
          try{
            const body=await readBody(req);
            const n=JSON.parse(body);
            if(Array.isArray(n.tasks)){
              /* 只要"筛选条件"整体变了（关键词/价格/地区/排序/发布时间/标签/品牌…）就清掉该任务的旧记录，
                 否则会出现"面板里混着上一个条件收进来的货"——看着就像"和官网差得离谱"。
                 清完立刻重建基线，避免刚清掉的那批已进 seen、面板反而变空。 */
              /* 签名必须只有一个来源：直接复用 sigOfTask()。
                 以前这里内联了一份，和 sigOfTask 各写一遍，改一处漏一处就会
                 出现"面板以为条件没变、主循环以为条件变了"的分裂判断。 */
              const SIGF=t=>sigOfTask(t);
              /* 签名必须只有一个来源：直接复用 sigOfTask()。
                 以前这里内联了一份，和 sigOfTask 各写一遍，改一处漏一处就会
                 出现"面板以为条件没变、主循环以为条件变了"的分裂判断。 */
              /* 【修 BUG-A 第二轮：根因不是"没补默认值"，而是"缺字段被当成改条件"】
                 第一版只给缺字段补默认值(normTask)，但补出来的默认值和旧配置里
                 用户真实设置的值不同（旧任务 maxPrice=500、storages=[256,512]），
                 所以「只提交了 name/keyword/province/city/sort/enabled 六个字段」
                 依然被判成条件变更，实测 340 条命中照样被清成 []。
                 正确语义是【部分更新】：按 name 对齐旧任务，提交里没出现的键保留旧值，
                 只有"明确提交且值真的不同"的键才算条件变更。
                 另外把清库改成要令牌：面板提交带 confirmClear:"REBUILD"，
                 非面板来源（curl / 脚本 / 别的网页 CSRF）不带令牌就只改配置、不动数据。
                 两道闸一起上：漏字段不再误判，误判了也删不掉。 */
              const normTask=function(t){
                t=t||{};
                return {
                  name:t.name!=null?String(t.name):"",
                  keyword:t.keyword!=null?String(t.keyword):"",
                  minPrice:(t.minPrice==null||t.minPrice==="")?null:Number(t.minPrice),
                  maxPrice:(t.maxPrice==null||t.maxPrice==="")?null:Number(t.maxPrice),
                  province:t.province||"",
                  city:t.city||"",
                  area:t.area||"",
                  sort:t.sort||"default",
                  priceSort:t.priceSort||"",
                  quickFilters:Array.isArray(t.quickFilters)?t.quickFilters:[],
                  brands:Array.isArray(t.brands)?t.brands:[],
                  versions:Array.isArray(t.versions)?t.versions:[],
                  storages:Array.isArray(t.storages)?t.storages.map(Number).filter(function(x){ return isFinite(x); }):[],
                  mustContain:Array.isArray(t.mustContain)?t.mustContain:[],
                  excludeWords:Array.isArray(t.excludeWords)?t.excludeWords:[],
                  descExcludeWords:Array.isArray(t.descExcludeWords)?t.descExcludeWords:[],
                  sellerBlockWords:Array.isArray(t.sellerBlockWords)?t.sellerBlockWords:[],
                  /* cpvFilters：官方筛选项 {pid:[vid,...]}，服务端属性筛选用 */
                  cpvFilters:(t.cpvFilters&&typeof t.cpvFilters==="object"&&!Array.isArray(t.cpvFilters))?t.cpvFilters:{},
                  /* 品类：只用两个值，别的（含老配置里的 undefined）一律按 phone 走老逻辑 */
                  category:(String(t.category||"")==="generic"?"generic":"phone"),
                  /* 下面四个不进签名，但必须原样留住，否则 cfg.tasks 被新数组覆盖后会丢配置
                     （尤其 enabled:false 会变成 undefined → 任务被当成启用）。 */
                  publishDays:(t.publishDays==null?0:(Number(t.publishDays)||0)),
                  credit:t.credit||"",
                  rowsPerPage:Math.max(5,Math.min(30,Number(t.rowsPerPage)||30)),
                  enabled:t.enabled!==false
                };
              };
              const oldByName={};
              (cfg.tasks||[]).forEach(function(t){ if(t&&t.name!=null) oldByName[String(t.name)]=t; });
              /* 部分更新：提交里的键覆盖旧值，没提交的键沿用旧值。 */
              const mergeTask=function(raw){
                const r=(raw&&typeof raw==="object")?raw:{};
                const key=String(r.name!=null?r.name:"");
                const base=oldByName[key]||{};
                return normTask(Object.assign({},base,r));
              };
              const newTasks=n.tasks.map(mergeTask);
              /* 清库令牌：面板的"保存并生效"会带；其余来源带不出来。 */
              const doingClear=(n.confirmClear==="REBUILD");
              let cleared=0;
              let changedN=0;
              const keep=[];
              rt.hits.forEach(function(h){
                const oldT=oldByName[String(h.task)];
                const nw=newTasks.find(function(t){ return t.name===h.task; });
                if(!nw){
                  /* 任务被删掉/改名：记录属于已经不存在的条件 */
                  changedN++;
                  if(doingClear){ cleared++; return; }
                  keep.push(h); return;
                }
                if(oldT){
                  let oldSig;
                  try{ oldSig=SIGF(normTask(oldT)); }catch(e){ oldSig=SIGF(oldT); }
                  if(oldSig!==SIGF(nw)){
                    /* 条件真的变了（关键词/价格/地区/排序/标签/屏蔽词） */
                    changedN++;
                    if(doingClear){ cleared++; return; }
                    keep.push(h); return;
                  }
                }
                /* 旧配置里找不到同名任务（老数据/手工改过 config.json）→ 没法比，按"没变"处理 */
                keep.push(h);
              });
              if(cleared){
                /* 清库前留一份快照：万一还是判错了，能手工捞回来 */
                try{ if(fs.existsSync(HITSF)) fs.copyFileSync(HITSF,path.join(DATA,"hits.before-clear-"+Date.now()+".json")); }catch(e){}
                rt.hits=keep; writeJSON(HITSF,rt.hits); log("条件已变更，清掉 "+cleared+" 条旧命中记录");
                /* 【优化#1】名单 hidden 里的也一起清 —— 否则下次解屏会把旧条件的货（含外省货）全回灌 */
                const hc1=sellerBlockClearHidden();
                if(hc1.sellers) log("   同步清掉屏蔽名单里囤的 "+hc1.items+" 条旧记录（"+hc1.sellers+" 个卖家）");
              } else if(changedN){
                /* 条件变了但没带令牌：只改配置，不动数据，把这件事记进日志让用户能看到。 */
                log("⚠ 条件变更未清库：缺 confirmClear 令牌，"+changedN+" 条旧记录保留（面板保存会自动带令牌）");
              }
              cfg.tasks=newTasks;
              if(cleared){ setTimeout(function(){ rebaselineNow("条件变更后重建基线").catch(function(e){ log("重建基线失败: "+e.message); }); },600); }
            }
            /* 只 merge 这几个顶层键。面板「保存并生效」只会提交它认识的字段，
               没列进来的键一律保留原值 —— 所以想把某个键做成界面可调，必须加在这里。
               autoBlock* 是商贩自动识别的参数：不在这里的话，面板改了也存不下来。
               注意它们都不进 sigOfTask，所以调整阈值不会触发清库 + 重翻 50 页。
               autoBlockByName = 信号 C（昵称像商家），默认开；
               autoBlockByDeals / autoBlockMinDeals = 信号 B（评价数），默认关；
               autoBlockByShop / autoBlockMinItems = 信号 D（卖家主页在售件数/简介），默认开。 */
            ["intervalSeconds","jitterSeconds","notify","publishTimeOffsetHours","seedMaxAgeHours","startMode",
             /* 这三个是「命中覆盖面」的新参数，都不进 sigOfTask，所以调整它们不会清库、不会重翻 50 页：
                incrementalPages   = 常规轮翻几页（默认 3）
                freshMaxAgeHours   = 新命中的发布时效闸门（默认 24 小时，0=关闭）
                placeholderPriceMax= 占位价阈值（默认 10 元，0=关闭） */
             /* maxDescPerPush = 每次推送最多现读几次商品详情（缓存命中不计数，默认 8）。
                它只影响推送阶段，不进 sigOfTask，所以调整它不会清库、不会重翻页。 */
             "incrementalPages","freshMaxAgeHours","placeholderPriceMax","storageStrict",
              "maxDescPerPush",
              "catchupMinGapHours","catchupMaxPages","catchupSilent","catchupPageGapMs","catchupMaxGapHours",
              /* 重启第一轮闸门（条数上限/积压时效）：只影响推送阶段，不进 sigOfTask，改它不会清库 */
              "bootPushMaxAgeHours","bootPushMaxCount","resumeMinGapSec",
              "nightSlowEnabled","nightStartHour","nightEndHour","nightIntervalSeconds",
              "viewWindowHours","windowCatchupMaxPages",
             /* 【2026-11-04 补】这 7 个原来只能手动改 config.json，面板完全没有入口。
                其中 deep* 四个是「限流节奏」——用户 11/3 被挤爆就是因为 deepPagesPerRound=10
                而面板改不了、也没提示。现在全部可改：
                  deepSweep         = 是否启用全量基线（关掉只扫新上架，不往回翻历史）
                  deepPagesPerRound = 基线每轮翻几页（代码钳 1~20，面板钳 1~10）
                  deepPageGapMs     = 基线页间隔毫秒（代码钳 >=1200）
                  deepMaxPages      = 基线总页数（代码硬钳 50）
                这三个都不进 sigOfTask，改完只影响下一轮，不会清库、不会重翻：
                  autoOpen          = 启动时自动打开面板页面
                  maxDescPerRound   = 每轮最多抓几条简介（控制额外请求量）
                  showExistingOnFirstRun = 首次/改条件时是否把当前在售全推一遍（高风险，面板有二次确认） */
             "deepSweep","deepPagesPerRound","deepPageGapMs","deepMaxPages",
             "autoOpen","maxDescPerRound","showExistingOnFirstRun",
             "autoBlockSellers","autoBlockMinCount","autoBlockWindowDays",
             "autoBlockByName","autoBlockByDeals","autoBlockMinDeals",
             "autoBlockByShop","autoBlockHardShops","autoBlockMinItems","autoBlockMaxProbePerRound",
              "remoteStatusUrl"].forEach(k=>{
               /* notify 单独处理：面板不回显明文凭据，直接赋值会把已填的 key 覆盖成空。
                  见 mergeNotifyConfig 的注释。 */
               if(k==="notify"){ if(n.notify!==undefined) cfg.notify=mergeNotifyConfig(n.notify, cfg.notify); return; }
               if(n[k]!==undefined) cfg[k]=n[k];
             });
            writeJSON(CFGF,cfg);
            /* 商贩识别的参数（阈值/窗口/昵称/评价数）本来只影响"下一轮"的候选计算，
               但用户点了"保存并生效"后如果面板上候选没变，会以为设置没生效。
               这里立刻重算一次，让勾选框当场反映结果。 */
            updateSellerSuspects();
            cfg.startMode=(String(cfg.startMode||"")==="auto")?"auto":"hold";
            const onlyWinKeys=Object.keys(n).length>0&&Object.keys(n).every(k=>k==="viewWindowHours"||k==="windowCatchupMaxPages");
            if(onlyWinKeys){
              const vh=Math.max(0,Math.min(24,Number(cfg.viewWindowHours)||0));
              const vp=Math.max(1,Math.min(5,Number(cfg.windowCatchupMaxPages==null?4:cfg.windowCatchupMaxPages)));
              log(vh>0?("视图时间窗已同步：最近 "+vh+" 小时（开机/断档自动补齐，单轮封顶 "+vp+" 页）"):"视图时间窗已设为「全部」（关闭按时间窗自动补页）");
            }else{
              log("筛选条件已更新（"+cfg.tasks.length+" 个任务）");
            }
            res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
            return res.end(JSON.stringify({ok:true,tasks:cfg.tasks}));
          }catch(e){
            res.writeHead(400,{"content-type":"application/json; charset=utf-8"});
            return res.end(JSON.stringify({ok:false,error:e.message}));
          }
        }
        res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
        /* GET 必须一起返回 autoBlock 全部键，否则面板重进筛选页时读不到当前值，
           会一直显示旧的默认值 —— 改了也看不出改没改。
           另外把卖家名单条数一起带上，面板可以据此显示"已屏蔽 N 个"。 */
        return res.end(JSON.stringify({
          tasks:cfg.tasks,
          intervalSeconds:cfg.intervalSeconds,
          /* 抖动秒数：面板「启动与节奏」要能读到当前值，否则显示空/0，改完也看不出生效没有 */
          jitterSeconds:Number(cfg.jitterSeconds!=null?cfg.jitterSeconds:30),
          /* 启动待命：面板要能读到当前值，并据此渲染「▶ 开始监控 / ⏸ 暂停扫描」 */
          startMode:(String(cfg.startMode||"" )==="auto")?"auto":"hold",
          /* 连点保护间隔（秒）：面板/调试要能读到当前值 */
          resumeMinGapSec:Number(cfg.resumeMinGapSec!=null?cfg.resumeMinGapSec:180),
          nightSlowEnabled:cfg.nightSlowEnabled!==false,
          nightStartHour:Number(cfg.nightStartHour!=null?cfg.nightStartHour:0),
          nightEndHour:Number(cfg.nightEndHour!=null?cfg.nightEndHour:7),
          nightIntervalSeconds:Math.max(60,Math.min(7200,Number(cfg.nightIntervalSeconds!=null?cfg.nightIntervalSeconds:1080))),
          viewWindowHours:Math.max(0,Math.min(24,Number(cfg.viewWindowHours)||0)),
          windowCatchupMaxPages:Math.max(1,Math.min(5,Number(cfg.windowCatchupMaxPages==null?4:cfg.windowCatchupMaxPages))),
          publishTimeOffsetHours:cfg.publishTimeOffsetHours,
          /* 基线补货时效闸门（小时）：面板要能读到当前值，否则改了看不出有没有生效 */
          seedMaxAgeHours:Number(cfg.seedMaxAgeHours==null?24:cfg.seedMaxAgeHours),
          /* 命中覆盖面的三个新参数：同样必须回传，否则面板重进筛选页读不到、改了看不出生效 */
          incrementalPages:Math.max(1,Math.min(10,Number(cfg.incrementalPages)||3)),
          freshMaxAgeHours:Number(cfg.freshMaxAgeHours==null?24:cfg.freshMaxAgeHours),
          placeholderPriceMax:Number(cfg.placeholderPriceMax==null?10:cfg.placeholderPriceMax),
          /* 容量严格模式：false=标题/标签都没写容量时放行（默认），true=看不出就丢 */
          storageStrict:!!cfg.storageStrict,
          catchupMinGapHours:Number(cfg.catchupMinGapHours==null?2:cfg.catchupMinGapHours),
          catchupMaxPages:Math.max(2,Math.min(30,Number(cfg.catchupMaxPages)||4)),
          catchupSilent:cfg.catchupSilent!==false,
          catchupPageGapMs:Math.max(1500,Math.min(15000,Number(cfg.catchupPageGapMs)||3500)),
          catchupMaxGapHours:Math.max(0,Math.min(720,Number(cfg.catchupMaxGapHours==null?24:cfg.catchupMaxGapHours))),
          bootPushMaxAgeHours:Math.max(0,Number(cfg.bootPushMaxAgeHours==null?2:cfg.bootPushMaxAgeHours)),
          bootPushMaxCount:Math.max(0,Math.min(50,Number(cfg.bootPushMaxCount==null?15:cfg.bootPushMaxCount))),
          autoBlockSellers:cfg.autoBlockSellers!==false,
          autoBlockMinCount:Math.max(2,Number(cfg.autoBlockMinCount||5)),
          autoBlockWindowDays:Math.max(1,Number(cfg.autoBlockWindowDays||7)),
          autoBlockByName:cfg.autoBlockByName!==false,
          autoBlockByDeals:!!cfg.autoBlockByDeals,
          autoBlockMinDeals:Math.max(1,Number(cfg.autoBlockMinDeals||100)),
          autoBlockByShop:cfg.autoBlockByShop!==false,
          autoBlockHardShops:cfg.autoBlockHardShops!==false,
          autoBlockMinItems:Math.max(1,Number(cfg.autoBlockMinItems||40)),
          autoBlockMaxProbePerRound:Math.max(0,Math.min(40,Number(cfg.autoBlockMaxProbePerRound!=null?cfg.autoBlockMaxProbePerRound:15))),
          /* 【2026-11-04 补】这 7 个键原来 GET 不回传，面板就算加了控件也读不到当前值，
             重进筛选页会一直显示默认值 —— 改了也看不出改没改。 */
          deepSweep:cfg.deepSweep!==false,
          deepPagesPerRound:Math.max(1,Math.min(20,Number(cfg.deepPagesPerRound)||3)),
          deepPageGapMs:Math.max(1200,Number(cfg.deepPageGapMs)||4000),
          deepMaxPages:Math.max(1,Math.min(50,Number(cfg.deepMaxPages)||50)),
          autoOpen:cfg.autoOpen!==false,
          maxDescPerRound:Math.max(0,Number(cfg.maxDescPerRound==null?15:cfg.maxDescPerRound)),
          showExistingOnFirstRun:cfg.showExistingOnFirstRun!==false,
          remoteStatusUrl:(typeof cfg.remoteStatusUrl==="string"?cfg.remoteStatusUrl:""),
          shopProbed:Object.keys(sellerProfiles).length,
          /* 推送配置原样回传：面板要能显示当前填了哪些渠道。
             密钥类字段（sendkey/token/secret/webhook）**只回传"是否已填"**，
             不回传明文 —— 面板是本地 127.0.0.1，但没必要让凭据在页面上裸奔，
             前端留空表示"不修改"，服务端 merge 时保留旧值。 */
          notify:notifyConfigForPanel(cfg.notify),
          notifyStats:notifyLayer.getStats(),
          priceMemoryCount:priceMemory.count()
        }));
      }
      if(u.startsWith("/__scan/read")){
        if(!requirePost(req,res)) return;
        try{
          const body=await readBody(req);
          const req2=body?JSON.parse(body):{};
          const nowMs=Date.now();
          let n=0;
          if(req2.all){
            rt.hits.forEach(function(h){ if(!h.read){ h.read=true; h.readAt=nowMs; n++; } });
          } else if(req2.itemId){
            rt.hits.forEach(function(h){ if(h.itemId===req2.itemId&&!h.read){ h.read=true; h.readAt=nowMs; n++; } });
          }
          scheduleHitsWrite();
          res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:true,marked:n}));
        }catch(e){
          res.writeHead(400,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:e.message}));
        }
      }
      if(u.startsWith("/__scan/unread")){
        if(!requirePost(req,res)) return;
        /* 误点「标记看过」后恢复：把 read 标记清掉（readAt 一并清），商品会回到"没看过的"列表 */
        try{
          const body=await readBody(req);
          const req2=body?JSON.parse(body):{};
          const ids=(req2.itemId?[req2.itemId]:(Array.isArray(req2.ids)?req2.ids:[])).map(String);
          let n=0;
          if(ids.length){
            rt.hits.forEach(function(h){
              if(ids.indexOf(String(h.itemId))>=0&&h.read){ h.read=false; delete h.readAt; n++; }
            });
          }
          scheduleHitsWrite();
          res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:true,restored:n}));
        }catch(e){
          res.writeHead(400,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:e.message}));
        }
      }
      if(u.startsWith("/__scan/hide")){
        if(!requirePost(req,res)) return;
        /* 「点开→置灰」与「标记看过→消失」是两个动作，不能共用 read 一个布尔。
           hidden 独立于 read：read=true 只是置灰沉底（点开链接自动标），
           hidden=true 才从列表里真正消失（用户手动点「标记看过/移除」）。 */
        try{
          const body=await readBody(req);
          const req2=body?JSON.parse(body):{};
          const nowMs=Date.now();
          let n=0;
          if(req2.itemId){
            rt.hits.forEach(function(h){ if(h.itemId===req2.itemId&&!h.hidden){ h.hidden=true; h.hiddenAt=nowMs; h.read=true; h.readAt=nowMs; n++; } });
          }
          scheduleHitsWrite();
          res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:true,hidden:n}));
        }catch(e){
          res.writeHead(400,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:e.message}));
        }
      }
      if(u.startsWith("/__scan/unhide")){
        if(!requirePost(req,res)) return;
        /* 撤销「标记看过」：把 hidden 清掉，商品回到列表（read 一并清回未看）。 */
        try{
          const body=await readBody(req);
          const req2=body?JSON.parse(body):{};
          const ids=(req2.itemId?[req2.itemId]:(Array.isArray(req2.ids)?req2.ids:[])).map(String);
          let n=0;
          if(ids.length){
            rt.hits.forEach(function(h){
              if(ids.indexOf(String(h.itemId))>=0&&h.hidden){ h.hidden=false; delete h.hiddenAt; h.read=false; delete h.readAt; n++; }
            });
          }
          scheduleHitsWrite();
          res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:true,restored:n}));
        }catch(e){
          res.writeHead(400,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:e.message}));
        }
      }
      if(u.startsWith("/__scan/clear")){
        /* 【修 BUG-E：/__scan/clear 无任何确认，一次 POST 就清空全库】
           实测：POST 空 body → 200 {"ok":true,"cleared":738}，738 条命中当场没了，
           而 writeJSON 是覆盖写、没有备份 → 不可恢复。
           浏览器里任何页面都能 fetch 到 127.0.0.1 的这个接口（CSRF 面），
           面板误触、脚本手滑是同一个后果。
           现在要求：① 必须 POST；② body 必须带 confirm:"CLEAR-HITS"；
                     ③ 清之前先把 hits.json 复制成 hits.before-clear-<时间戳>.json。 */
        try{
          if(req.method!=="POST"){
            res.writeHead(405,{"content-type":"application/json; charset=utf-8"});
            return res.end(JSON.stringify({ok:false,error:"需要 POST"}));
          }
          const cb=await readBody(req);
          let cj={}; try{ cj=JSON.parse(cb||"{}"); }catch(e){ cj={}; }
          if(cj.confirm!=="CLEAR-HITS"){
            res.writeHead(400,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
            return res.end(JSON.stringify({ok:false,error:"缺少 confirm 令牌",hint:'body 需要 {"confirm":"CLEAR-HITS"}'}));
          }
          const n=rt.hits.length;
          try{ if(fs.existsSync(HITSF)&&fs.statSync(HITSF).size>2) fs.copyFileSync(HITSF,path.join(DATA,"hits.before-clear-"+Date.now()+".json")); }catch(e){}
          /* 【优化#1】先清名单 hidden 再清 hits —— 两边必须同时清，
             只清 hits 的话，下次「解除屏蔽」会把屏蔽期间囤下的记录（含外省货）全部回灌。 */
          const hc2=sellerBlockClearHidden();
          if(hc2.sellers) log("   同步清掉屏蔽名单里囤的 "+hc2.items+" 条旧记录（"+hc2.sellers+" 个卖家）");
          rt.hits=[];
          writeJSON(HITSF,rt.hits);
          log("已清空 "+n+" 条命中记录（清空前快照已留存在 data 目录）");
          rebaselineNow("清空记录后").catch(function(e){ log("重建基线异常: "+e.message); });
          res.writeHead(200,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:true,cleared:n}));
        }catch(e){
          res.writeHead(400,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:e.message}));
        }
      }
      if(u.startsWith("/__scan/qr")){
        /* 面板内扫码登录的三个接口：
             GET  /__scan/qr        → 直接吐 PNG 二维码（<img src="/__scan/qr?t=...">）
             GET  /__scan/qrstatus  → {ok, logged, unb, err, age}，面板轮询用
             POST /__scan/qrclose   → 关掉后台登录页（用户点"取消"）
           全部不重启监控、不弹窗口。已经在登录态时直接返回已登录，不出二维码。 */
        const q=u.split("?")[0];
        if(q==="/__scan/qr"){
          /* 已经登录了就不用出码了：给一张很小的占位 PNG，面板那边会先查 qrstatus */
          if(bstate.loginOkAt&&Date.now()-bstate.loginOkAt<300000&&freshInfo.loginBad!==true){
            const body=JSON.stringify({ok:true,logged:true});
            res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
            return res.end(body);
          }
          try{
            const png=await loginSessQr(/[?&]new=1/.test(u));
            res.writeHead(200,{"content-type":"image/png","content-length":png.length,"cache-control":"no-store"});
            return res.end(png);
          }catch(e){
            const body=JSON.stringify({ok:false,error:String(e.message).slice(0,160)});
            res.writeHead(500,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
            return res.end(body);
          }
        }
        if(q==="/__scan/qrstatus"){
          let out={ok:true,logged:false,unb:null,err:"",age:0,injected:0};
          /* 【修 BUG-K：面板"已登录"判断和实际扫描身份脱节】
             这里原来只看 loginSess（面板扫码专用的那个会话），完全不看主监控自己的 cookie 登录态。
             实测：主监控登录完全正常（unb 有值，havana 3/5），接口却返回 logged:false, unb:null
             → 面板显示未登录，用户反复去扫码；而扫码用的是另一个持久化 profile，
             跟主监控正在用的 cookie 根本不是一回事，扫完还是一样。
             现在：主监控登录态（freshInfo.loginUnb 且没被判 loginBad）也算已登录，
             并用 sessLogged / mainLogged 分开告知来源，面板可以按需展示。 */
          const __sessOk=!!(bstate.loginSess&&bstate.loginSess.ctx);
          const __mainOk=!!(freshInfo.loginUnb&&freshInfo.loginBad!==true);
          out.logged=__sessOk||__mainOk;
          /* 【2026-11-05】sessLogged 必须表示"这次扫码真的扫到了新账号"，
             不能等于 __sessOk（那只表示后台登录页开着）。
             否则面板一打开二维码就收到 sessLogged:true → 判定成功 → 自动收起。 */
          out.sessLogged=false;
          out.mainLogged=__mainOk;
          if(__mainOk&&!out.unb) out.unb=freshInfo.loginUnb;
          if(bstate.loginSess&&bstate.loginSess.ctx){
            bstate.loginSess.lastHit=Date.now();
            out.age=Math.round((Date.now()-(bstate.loginSess.at||Date.now()))/1000);
            try{
              const r=await loginSessFinish();
              if(r&&r.logged){
                out.logged=true; out.sessLogged=true; out.unb=r.unb; out.injected=r.injected||0;
                /* 扫码成功立刻清掉旧的“登录会话已过期”红字报错，并放行连点保护（点开始监控立刻开扫，不等 180 秒） */
                try{ clearStaleLoginErrors(); }catch(_){}
                try{ rt.lastRoundAt=0; rt.resumeNotBefore=0; }catch(_){}
              }
            }catch(e){ out.err=String(e.message).slice(0,120); }
          }else if(bstate.loginSess&&bstate.loginSess.err){
            out.err=bstate.loginSess.err;
          }
          /* 上面的 loginSessFinish 分支只会把 logged 置 true，不会置 false；
             这里再兜一次，保证主监控已登录时不会被改成未登录。 */
          if(!out.logged&&__mainOk){ out.logged=true; out.unb=out.unb||freshInfo.loginUnb; }
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify(out));
        }
        if(q==="/__scan/qrclose"){
          if(!requirePost(req,res)) return;
          loginSessClose();
          log("面板扫码登录：已取消（后台登录页已关闭）");
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:true}));
        }
      }
      if(u.startsWith("/__scan/relogin")){
        if(!requirePost(req,res)) return;
        /* 面板上的【立即重新登录】：
           登录必须独占 data\browser-profile，所以顺序只能是
             先退出本监控（释放配置锁） → 再跑 login-manual.cjs → 再重启监控。
           这里只负责"先回执、再退出、并把整个流程交给 3-重新登录并恢复.cmd"，
           不要在监控进程里自己去开登录窗口 —— 配置锁还在自己手上，必冲突。 */
        const body=JSON.stringify({ok:true,msg:"监控即将停止，登录窗口会弹出；登录完成后监控自动重启"});
        res.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Content-Length":Buffer.byteLength(body)});
        res.end(body);
        log("收到面板【立即重新登录】指令 → 启动登录流程（本监控将退出，登录完成后自动重启）。");
        setTimeout(function(){
          try{
            const cp=require("child_process");
            const cmdFile=path.join(ROOT,"3-重新登录并恢复.cmd");
            if(fs.existsSync(cmdFile)){
              /* 【BUG 修复 2026-11-05】这里原来写的是
                   cp.spawn("cmd",["/c","start","","\\""+cmdFile+"\\""],…)
                 但 Node 给参数包引号时会把空标题 "" 破坏成 "\"\""，start 认不出标题，
                 整条命令静默失效（子进程 exit=0、什么都不执行）—— 表现就是点「用浏览器窗口登录」
                 后监控停了、登录窗口却不出现。
                 改用 windowsVerbatimArguments，把命令串原样交给 cmd.exe，
                 等价于手敲：cmd /c start "" "D:\…\3-重新登录并恢复.cmd" */
              cp.spawn("cmd.exe",["/c","start","\"\"","\""+cmdFile+"\""],{detached:true,stdio:"ignore",windowsHide:false,cwd:ROOT,windowsVerbatimArguments:true}).unref();
            }else{
              /* 脚本被删了：至少把登录程序本身拉起来，别让按钮变成死键。
                 login-manual.cjs 跟 monitor.cjs 用同一个 node.exe（就是当前进程自己），
                 所以不用重新探测运行时路径。 */
              log("警告：找不到 3-重新登录并恢复.cmd，改为直接启动 login-manual.cjs。");
              try{
                cp.spawn(process.execPath,["login-manual.cjs"],{detached:true,stdio:"ignore",windowsHide:false,cwd:ROOT}).unref();
              }catch(e2){ log("直接启动登录程序也失败了: "+e2.message+" —— 请手动双击【0-首次扫码登录.cmd】。"); }
            }
          }catch(e){ log("启动登录流程失败: "+e.message); }
          shutdown(0,"relogin");
        },900);
        return;
      }
      if(u.startsWith("/__scan/resume")){
        if(!requirePost(req,res)) return;
        /* 解除「启动待命」：点一下立刻开始扫。登录态在启动时已经还原好了，这里不发任何请求。 */
        holdSet(false,"面板/托盘");
        /* 【连点保护】距上一轮开始不足 resumeMinGapSec 秒时不立刻开跑，顺延到 lastRoundAt+间隔。
           用「取较大值」累积：连点十次目标时间不动，仍然只跑一轮。 */
        const __gap=Math.max(0,Math.min(3600,Number(cfg.resumeMinGapSec!=null?cfg.resumeMinGapSec:180)))*1000;
        const __since=rt.lastRoundAt>0?(Date.now()-rt.lastRoundAt):1e9;
        if(__gap>0&&rt.lastRoundAt>0&&__since<__gap){
          const __to=rt.lastRoundAt+__gap;
          if(__to>rt.resumeNotBefore) rt.resumeNotBefore=__to;
        }else{
          rt.resumeNotBefore=0;
        }
        const __waitSec=Math.max(0,Math.ceil((rt.resumeNotBefore-Date.now())/1000));
        res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
        return res.end(JSON.stringify({ok:true,hold:false,throttleLeft:Math.max(0,(throttle.until||0)-Date.now()),waitSec:__waitSec,at:new Date().toISOString()}));
      }
      if(u.startsWith("/__scan/hold")){
        if(!requirePost(req,res)) return;
        /* 主动暂停：不退出进程、不关浏览器，只是不再发请求。 */
        holdSet(true,"面板/托盘");
        res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
        return res.end(JSON.stringify({ok:true,hold:true,at:new Date().toISOString()}));
      }
      if(u.startsWith("/__scan/stop")){
        /* 【只认 POST 2026-11-04】这个路由原来不判 method —— 在浏览器地址栏敲一下
           /__scan/stop 或者被别的东西 GET 一下，监控就真停了（我自己的探针就误停过一次）。
           托盘 Stop-All 用的是 POST，所以收紧成只认 POST 不影响任何正常路径。 */
        if(req.method!=="POST"){
          res.writeHead(405,{"content-type":"application/json; charset=utf-8","cache-control":"no-store","allow":"POST"});
          return res.end(JSON.stringify({ok:false,error:"method not allowed; use POST"}));
        }
        /* 面板上的【停止监控】：先回执，再走正常收尾（关浏览器、清临时进程）后退出。
           等价于关掉那个黑色命令行窗口。 */
        const body=JSON.stringify({ok:true,msg:"监控已停止，重新双击 闲鱼扫货监控.exe（或托盘菜单「启动监控」）即可继续"});
        res.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Content-Length":Buffer.byteLength(body)});
        res.end(body);
        log("收到面板【停止监控】指令 → 3 秒后退出（已命中记录都已落盘）。");
        setTimeout(function(){ shutdown(0,"stop"); },500); /* 2026-11-05 退出卡顿优化：回执同步发出，500ms 足够，无需等 3 秒 */
        return;
      }
      if(u.startsWith("/__scan/logout")){
        /* 【退出闲鱼账号 2026-11-09】纯本机动作，不走闲鱼服务器、不通知平台。
           只清这台电脑上的登录凭证，并把监控切到待命 —— 否则下一轮会以游客身份
           继续发搜索请求，抓到 6 小时前的旧数据、白耗接口。 */
        if(req.method!=="POST"){
          res.writeHead(405,{"content-type":"application/json; charset=utf-8","cache-control":"no-store","allow":"POST"});
          return res.end(JSON.stringify({ok:false,error:"method not allowed; use POST"}));
        }
        try{
          /* 先备份，点错了能把 cookies.json 放回去恢复 */
          if(fs.existsSync(COOKIEF)&&fs.statSync(COOKIEF).size>2){
            const __lb=path.join(DATA,"cookies.before-logout-"+Date.now()+".json");
            try{ fs.copyFileSync(COOKIEF,__lb); }catch(e){}
          }
          if(fs.existsSync(COOKIEF)){ try{ fs.unlinkSync(COOKIEF); }catch(e){} }
          bstate.loggedOut=true;
          bstate.loginOkAt=0; bstate.loginOkUnb=null;
          await clearBrowserCookies();
          loginSessClose();
          freshInfo.loginUnb=null;
          freshInfo.loginStrong=0;
          freshInfo.loginSessMarks=0;
          freshInfo.loginLevel="bad";
          freshInfo.loginWhy="已手动退出账号";
          freshInfo.loginBad=true;
          freshInfo.login=null;
          holdSet(true,"退出账号");
          rt.nextScanAt=new Date().toISOString();
          log("已退出闲鱼账号：本机登录凭证已清除，监控进入待命（重新扫码即可恢复）");
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:true,hold:true,msg:"已退出，监控进入待命"}));
        }catch(e){
          res.writeHead(500,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:false,error:String(e.message).slice(0,160)}));
        }
      }
  
      /* ===== 体检 GET /__scan/selfcheck =====
         【为什么要有它】用户问"程序现在正常吗"时，以前只能翻 data\monitor.log、看面板横幅、
         再手工查几个 JSON。这个端点把"判断程序是否健康"需要的量一次性算好返回，
         面板上那个「体检」按钮就是打它。
         原则：**只读**。不扫页、不写 hits/seen、不推送、不改任何状态文件。
         （/__scan/diag 会真的翻页，慢且会扰动风控；体检不能那样。）
         返回 rank 字段：ok / warn / bad，面板按最差的那条决定横幅颜色。 */
      if(u.startsWith("/__scan/selfcheck")){
        try{
          const now=Date.now();
          const mins=function(ms){ return (ms==null||!isFinite(ms))?null:Math.round(ms/60000); };
          /* 【启动预热期 2026-10-29】刚起来的头一分钟里 checkLogin() 还没跑、lastRoundAt 还是 0，
             登录项会被判成 bad —— 托盘一启动就亮红灯，用户会对红色脱敏。
             这里把"还没开始检查"和"检查过且确实坏了"分开：一轮都没跑完时登录项最多给 warn；
             跑完一轮之后照旧按真实判据走。 */
          const warmingUp=!rt.lastRoundAt;
          const ago=function(t){ return (t&&t>0)?Math.max(0,Math.round((now-t)/1000)):null; };
          const items=[];
          const add=function(rank,key,label,detail,hint){
            items.push({rank:rank,key:key,label:label,detail:detail||"",hint:hint||""});
          };
  
          /* ① 登录态：unb + havana 标记数。跟面板顶部徽标同一套判据，不另起炉灶。 */
          const unb=freshInfo.loginUnb||null;
          const strong=Number(freshInfo.loginStrong||0);
          const loginBad=!!freshInfo.loginBad;
          if(!unb&&warmingUp) add("warn","login","登录","正在启动，还没做第一次登录检查（还没跑完一轮）","等 1~2 分钟再看；如果一直这样，点面板「体检」重查");
          else if(!unb) add("bad","login","登录","没有读到登录身份（unb 为空）","点面板「扫码登录」或双击 3-重新登录并恢复.cmd");
          else if(loginBad) add("bad","login","登录","unb="+unb+"，但"+String(freshInfo.loginWhy||"登录凭证不完整")+"，平台按游客给旧数据","点面板「登录 / 换号」重新扫一次；在此之前抓到的商品都是旧的");
          else if(String(freshInfo.loginLevel||"")==="warn") add("warn","login","登录","unb="+unb+"（sgcookie+tfstk 齐全，但"+String(freshInfo.loginWhy||"会话级 cookie 暂缺")+"）","通常下一轮自动恢复，不影响抓取");
          else add("ok","login","登录","unb="+unb+"（sgcookie + tfstk 齐全）");
  
          /* ② 最近一轮扫描：多久之前、有没有报错。这是"程序还活着吗"最直接的证据。 */
          /* 【启动待命 2026-11-04】待命期间「一轮都没跑」是预期行为，不是故障。 */
          if(rt.holdOn){
            const hm=rt.holdSince?Math.max(0,Math.round((now-rt.holdSince)/60000)):0;
            add("ok","hold","启动待命","待命中 "+hm+" 分钟，本次启动还没有发出任何搜索请求","点面板「▶ 开始监控」或托盘「开始监控」开始扫；脚本里可以先改好筛选条件再点");
          }
          else if(!rt.lastRoundAt) add("warn","round","扫描进度","还没跑完过一轮（刚启动？）","等 1~2 分钟再看");
          else{
            const gapSec=Math.round((now-(rt.lastRoundDoneAt||rt.lastRoundAt))/1000);
            const expect=Math.round((Number(cfg.intervalSeconds)||90)+(Number(cfg.jitterSeconds)||30));
            const detail="最后一轮 "+mins(now-rt.lastRoundAt)+" 分钟前结束，本轮新命中 "+rt.lastRoundFresh+" 条；"
              +"计划间隔 "+expect+" 秒，实际已过 "+gapSec+" 秒";
            if(rt.lastRoundErr) add("bad","round","扫描进度",detail+"；本轮报错："+rt.lastRoundErr,"把这段报错原文发出来，多半是闲鱼接口或字段改了");
            else if(gapSec>expect*3+120) add("warn","round","扫描进度",detail,"比计划慢很多，看看是不是在限流冷却或人工验证中");
            else add("ok","round","扫描进度",detail);
          }
  
          /* ③ 接口健康：token 连续失败 / 签名被拒 / 限流，三件事各有各的处理办法，别混在一起说。 */
          if(rt.tokenWarn||rt.tokenFail>=2) add("bad","token","接口鉴权","连续 "+rt.tokenFail+" 轮接口失败（大概率 _m_h5_tk 签名 token 过期）","双击 3-重新登录并恢复.cmd 重新扫码");
          else if(rt.signFailRounds>0) add("warn","token","接口鉴权","签名被拒 "+rt.signFailRounds+" 轮（FAIL_SYS_ILLEGAL_ACCESS）","通常下一轮会自愈；连续出现就重新扫码");
          /* 【网络类错误分级 2026-11-04】断网单独一条，别混进「接口鉴权」 */
          if(rt.netErrRounds>0) add("warn","net","网络","已经连续 "+rt.netErrRounds+" 轮连不上网（断网/睡眠/切网）","网络恢复后会自动继续，不用重新登录");
          else add("ok","token","接口鉴权","token 正常，签名未被拒");
  
          const thrLeft=Math.max(0,(throttle.until||0)-now);
          if(thrLeft>0) add("warn","throttle","平台限流","冷却中，还要等 "+Math.round(thrLeft/1000)+" 秒（第 "+throttle.level+" 级退避："+(throttle.reason||"")+"）","别重启、别手动刷新，等它自己退避到 0");
          else if(freshInfo.throttled) add("warn","throttle","平台限流","最近一轮被判限流","把 intervalSeconds 从 "+(cfg.intervalSeconds||240)+" 调到 480 再看几轮");
          else add("ok","throttle","平台限流","没有被限流");
  
          /* ④ 少返（服务端说 N 条、实际只给几条）：这是"接口还通但被降级"的信号，比报错更隐蔽。 */
          if(freshInfo.degraded) add("warn","degraded","数据质量",
            "疑似被风控降级："+(freshInfo.note||"服务端少返")
              +(bstate.sessionRebuilds>0?"（本次运行已自动重建会话 "+bstate.sessionRebuilds+" 次）":""),
            bstate.sessionRebuilds>0
              ? "已自动重建 "+bstate.sessionRebuilds+" 次仍在给旧数据 —— 多半是平台侧缓存，等十几分钟再看；别急着重登"
              : "下一轮起若连续旧数据会自动重建会话，不用手动处理");
          else{
            const meta=bstate.lastSearchMeta||{};
            if(meta.rows!=null&&meta.requested&&meta.declared!=null&&meta.rows<Math.floor(meta.requested/2)&&meta.declared>meta.rows)
              add("warn","degraded","数据质量","最后一页要 "+meta.requested+" 条只给了 "+meta.rows+" 条（服务端自报 "+meta.declared+" 条）","可能是限流前兆，观察下一轮");
            else add("ok","degraded","数据质量","没有少返，数据量正常");
          }
  
          /* ⑤ 浏览器内核：只报版本，不联网检查。Chromium 钉在 browsers.json 的 revision 上，
             不会自己升级；这里列出来是为了"哪天闲鱼改了前端、怀疑内核太老"时有个明确数字。 */
          let chromiumVer="未知";
          try{ const pc=require(path.join(PW,"package.json")); chromiumVer="chromium "+(pc.version||"?")+" (playwright)"; }catch(e){ chromiumVer="读不到 playwright 版本"; }
          let chromeExe="";
          try{
            const bj=JSON.parse(fs.readFileSync(path.join(PW,"browsers.json"),"utf8"));
            const cb=(bj.browsers||[]).filter(function(x){ return x&&x.name==="chromium"; })[0];
            if(cb) chromiumVer="Chromium "+(cb.browserVersion||"?")+"（playwright "+((function(){ try{ return require(path.join(PW,"package.json")).version; }catch(e){ return "?"; } })())+"，revision "+cb.revision+"）";
          }catch(e){}
          try{
            const lp=path.join(DATA,"browser-profile");
            if(fs.existsSync(lp)) chromeExe="浏览器目录已就绪";
            else chromeExe="浏览器目录还没建（第一次启动会自己建）";
          }catch(e){}
          add("ok","engine","浏览器内核",chromiumVer+"；"+chromeExe,"内核不会自己升级（Playwright 按写死的 revision 找目录），现状能跑就一直能跑");
  
          /* ⑥ 数据文件：能不能读、多少条。损坏的价格记忆会让"综合分"全变成 0，
             以前解析失败只写一行警告，用户完全看不到，这里直接标红。 */
          try{
            const pmBroken=(typeof priceMemory.isBroken==="function")?!!priceMemory.isBroken():false;
            if(pmBroken) add("bad","data","数据文件","price-memory.json 解析失败，价格历史等于清零","备份后删掉 data\\price-memory.json，程序会重建（会丢价格记忆）");
            else add("ok","data","数据文件","价格记忆 "+priceMemory.count()+" 条 · 命中 "+rt.hits.length+" 条 · 已见 "+Object.keys(seen).length+" 键 · 描述缓存 "+Object.keys(descCache).length+" 条 · 卖家档案 "+Object.keys(sellerProfiles).length+" 条");
          }catch(e){ add("warn","data","数据文件","读取统计失败："+String(e.message||e).slice(0,120)); }
  
          /* ⑦ 基线：改筛选条件后要重建的 50 页。这时"一条都不推"是设计如此，必须明说，
             否则用户会以为坏了。 */
          try{
            const pend=Object.keys(__seedPending||{}).filter(function(k){ return (cfg.tasks||[]).some(function(t){ return t&&t.name===k; }); });
            const doing=(cfg.tasks||[]).filter(function(t){ return t&&t.enabled!==false&&deepState[t.name]!==sigOfTask(t); });
            if(doing.length) add("warn","baseline","基线重建",doing.map(function(t){ return t.name; }).join("、")+" 正在重建基线，期间历史在售不推送（新上架照常推）","等它走完 50 页，通常 20~40 分钟");
            else if(pend.length) add("warn","baseline","基线重建",pend.join("、")+" 待续翻","等它走完");
            else add("ok","baseline","基线重建","基线已完成，按正常节奏抓新");
          }catch(e){}
  
          /* ⑧ 推送：没配渠道等于"扫到了也不告警"，这是个常见误配置。 */
          try{
            const nc=notifyLayer.normalizeConfig(cfg.notify||{});
            const on=notifyLayer.buildEnabled(nc).filter(function(t){ return t.def&&t.def.key!=="log"; });
            const st=(typeof notifyLayer.getStats==="function")?notifyLayer.getStats():null;
            const statTxt=st?("累计成功 "+(st.sent||0)+" / 失败 "+(st.failed||0)):"";
            const rq=(function(){ try{ const a=notifyRetryLoad(); return a.length; }catch(e){ return 0; } })();
            if(!nc.enabled) add("warn","notify","推送","总开关是关的，命中不会推手机","在面板「筛选设置」底部把推送总开关打开");
            else if(!on.length) add("warn","notify","推送","一个渠道都没启用（只剩本地日志）","在面板「消息推送」里选一个渠道填好并勾上");
            else add("ok","notify","推送","已启用 "+on.map(function(t){ return t.def.label||t.def.key; }).join("、")+"；"+statTxt+(rq?("；待补发 "+rq+" 条"):""));
          }catch(e){ add("warn","notify","推送","读取推送配置失败："+String(e.message||e).slice(0,120)); }
  
          /* ⑨ 守护进程：它不在同一个进程里。guard 活着的时候，每轮探通都会调 gsave(false)，
             而 gsave 非 force 时限流 10 分钟 —— 所以 guard-state.json 的 mtime 最多滞后 10 分钟，
             是"守护还在盯"最可靠的活证据。guard.log 只在有事件时才写（可能几小时不动），
             单独拿它判断会误报"守护没在跑"（实测踩过：一台正常运行的机器被判成 29887968 分钟没动静）。 */
          try{
            const sf=path.join(DATA,"guard-state.json");
            const lf=path.join(DATA,"guard.log");
            let bestMs=0, bestName="";
            if(fs.existsSync(sf)){ const t=fs.statSync(sf).mtimeMs; if(t>bestMs){ bestMs=t; bestName="guard-state.json"; } }
            if(fs.existsSync(lf)){ const t=fs.statSync(lf).mtimeMs; if(t>bestMs){ bestMs=t; bestName="guard.log"; } }
            if(!bestMs) add("warn","guard","守护进程","没有任何守护痕迹（没有 guard-state.json / guard.log），说明从没用守护启动过","想要「死了自动重启 + 推告警」，双击 闲鱼扫货监控.exe（托盘会拉起守护）");
            else{
              const idleMin=mins(now-bestMs);
              if(idleMin<=20) add("ok","guard","守护进程","守护正在运行（"+bestName+" 最近 "+idleMin+" 分钟内有更新）");
              else add("warn","guard","守护进程","守护进程可能没在跑："+bestName+" 已经 "+idleMin+" 分钟没更新","托盘菜单点「重启监控」即可把守护一起叫起来（不影响当前监控）");
            }
          }catch(e){}
  
          const rank=(items.some(function(x){ return x.rank==="bad"; }))?"bad":(items.some(function(x){ return x.rank==="warn"; })?"warn":"ok");
          const summary={ok:"一切正常",warn:"能用，但有 " + items.filter(function(x){ return x.rank==="warn"; }).length + " 项要留意",bad:"有 " + items.filter(function(x){ return x.rank==="bad"; }).length + " 项需要处理"}[rank];
          const out={
            ok:true, rank:rank, summary:summary, at:new Date().toISOString(),
            uptimeSec:Math.round((now-bootAt)/1000),
            roundNo:rt.roundNo, items:items,
            raw:{ loginUnb:unb, loginStrong:strong, loginBad:loginBad, tokenFail:rt.tokenFail, tokenWarn:rt.tokenWarn,
                  signFailRounds:rt.signFailRounds, loginLevel:freshInfo.loginLevel||null, loginWhy:freshInfo.loginWhy||"",
                  loginSessMarks:(freshInfo.loginSessMarks!=null?freshInfo.loginSessMarks:null),
                  throttle:{level:throttle.level,until:throttle.until,reason:throttle.reason},
                  lastRoundAt:rt.lastRoundAt?new Date(rt.lastRoundAt).toISOString():null,
                  lastRoundDoneAt:rt.lastRoundDoneAt?new Date(rt.lastRoundDoneAt).toISOString():null,
                  lastRoundErr:rt.lastRoundErr, lastRoundFresh:rt.lastRoundFresh, lastRoundSeeded:rt.lastRoundSeeded,
                  degraded:!!freshInfo.degraded, note:freshInfo.note||"", nextScanAt:rt.nextScanAt,
                  staleRounds:bstate.staleRounds, sessionRebuilds:bstate.sessionRebuilds,
                  hits:rt.hits.length, seen:Object.keys(seen).length, priceMem:priceMemory.count(),
                  chromium:chromiumVer }
          };
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify(out));
        }catch(e){
          res.writeHead(500,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify({ok:false,error:String((e&&e.message)||e).slice(0,300)}));
        }
      }
          if(u.startsWith("/__scan/diag")){
        /* 【只读诊断】逐条回答「为什么池子里有十几分钟前的新货，面板却停在几小时前」。
           做法：按当前任务把 1..incrementalPages 页真实拉一遍，每条都过一遍 localFilter，
           把「发布时间 / 价格 / 地区 / 标题 / 是否通过 / 被哪条规则挡掉 / 是否已在 seen」全部列出来，
           只读、不写 hits/seen/word-hits，不推送。
           为什么要它：以前只能从「筛后 23 条」这种聚合数字反推，用户看到「最新一条发布于 12 分钟前」
           和自己的面板对不上，只能怀疑程序算错时间 —— 实际是聚合数字把「池子里有」和「过滤后还在」混在了一起。 */
        try{
          const dq=new URLSearchParams((u.split("?")[1]||""));
          const task=Object.assign({},(cfg.tasks||[]).find(t=>t.enabled!==false)||(cfg.tasks||[])[0]||{keyword:""});
          if(dq.has("keyword")) task.keyword=dq.get("keyword");
          if(dq.has("prov")) task.province=dq.get("prov");
          if(dq.has("city")) task.city=dq.get("city");
          if(dq.has("area")) task.area=dq.get("area");
          if(dq.has("maxPrice")) task.maxPrice=(dq.get("maxPrice")==="")?null:Number(dq.get("maxPrice"));
          if(dq.has("minPrice")) task.minPrice=(dq.get("minPrice")==="")?null:Number(dq.get("minPrice"));
          if(dq.get("noStorage")==="1") task.storages=[];
          if(dq.get("noPrice")==="1"){ task.maxPrice=null; task.minPrice=null; }
          if(rt.holdOn){
            res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
            return res.end(JSON.stringify({ok:false,hold:true,
              msg:"程序处于待命状态，不会发出搜索请求。点【▶ 开始监控】后再诊断。"}));
          }
          const rows=[];
          const seenFlag={};
          const maxP=Math.max(1,Math.min(10,Number(dq.get("pages")||cfg.incrementalPages)||3));
          await withPageLock("diag",async function(){
            const wsave=snapshotWordHits();
            try{
              for(let pg=1; pg<=maxP; pg++){
                if(pg>1) await nap(1200);
                let list=[];
                try{ list=await callSearch(task,pg); }
                catch(e){ rows.push({page:pg,error:String(e.message).slice(0,160)}); continue; }
                for(const it of list){
                  if(seenFlag[it.itemId]) continue;
                  seenFlag[it.itemId]=1;
                  setSellerBlockSilent(false);
                  resetDropStats();
                  let ok=false;
                  try{ ok=localFilter(task,it); }catch(e){ rows.push({page:pg,itemId:it.itemId,filtErr:String(e.message).slice(0,80)}); continue; }
                  const dl=dropStatsLine();
                  rows.push({page:pg,itemId:it.itemId,publishTime:Number(it.publishTime||0),
                    publishAt:it.publishAt,ageMin:it.ageMinutes,price:it.price,area:it.area,
                    tags:(it.tags||[]).slice(0,3),title:String(it.title||"").slice(0,70),
                    pass:ok,dropReason:ok?"":dl,inSeen:!!seen[it.itemId]});
                }
              }
            }finally{
              /* wordHits 还原：localFilter 里的 noteWordHit 会累加计数，诊断不该留痕 */
              restoreWordHits(wsave);
            }
          });
          const good=rows.filter(r=>!r.error&&!r.filtErr);
          good.sort((a,b)=>(b.publishTime||0)-(a.publishTime||0));
          const passed=good.filter(r=>r.pass);
          const dropped=good.filter(r=>!r.pass);
          const byReason={};
          dropped.forEach(r=>{ const k=String(r.dropReason||"其他").split(" ")[0]||"其他"; byReason[k]=(byReason[k]||0)+1; });
          const out={
            ok:true,
            at:new Date().toISOString(),
            task:task.name||task.keyword,
            cond:{keyword:task.keyword,province:task.province,city:task.city,area:task.area,
              maxPrice:task.maxPrice,minPrice:task.minPrice,storages:task.storages,
              brands:task.brands,excludeWords:task.excludeWords,publishDays:task.publishDays},
            pagesTried:maxP,
            override:{keyword:task.keyword,prov:task.province,city:task.city,area:task.area,maxPrice:task.maxPrice,minPrice:task.minPrice,storages:task.storages},
            poolTotal:good.length,
            passedCount:passed.length,
            droppedCount:dropped.length,
            dropReasons:byReason,
            newestInPool:good.length?{publishAt:good[0].publishAt,ageMin:good[0].ageMin,price:good[0].price,title:good[0].title}:null,
            newestPassed:passed.length?{publishAt:passed[0].publishAt,ageMin:passed[0].ageMin,price:passed[0].price,title:passed[0].title,inSeen:passed[0].inSeen}:null,
            /* 前 25 条按发布时间倒序，带判定 —— 用户直接能看出「最新的一批为什么没进面板」 */
            top:good.slice(0,25),
            byPage:(function(){
              const m={};
              good.forEach(function(r){ const k="p"+r.page; if(!m[k]) m[k]={page:r.page,count:0,newest:"",oldest:""}; m[k].count++; if(!m[k].newest||r.publishTime>m[k].newestT){ m[k].newestT=r.publishTime; m[k].newest=r.publishAt; } if(!m[k].oldest||r.publishTime<m[k].oldestT){ m[k].oldestT=r.publishTime; m[k].oldest=r.publishAt; } });
              return Object.keys(m).sort(function(a,b){return m[a].page-m[b].page;}).map(function(k){ var o=m[k]; delete o.newestT; delete o.oldestT; return o; });
            })(),
            errors:rows.filter(r=>r.error||r.filtErr)
          };
          res.writeHead(200,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});
          return res.end(JSON.stringify(out));
        }catch(e){
          res.writeHead(500,{"content-type":"application/json; charset=utf-8"});
          return res.end(JSON.stringify({ok:false,error:String(e.message||e)}));
        }
      }
  
      if(u.startsWith("/__scan/hits.json")){
        /* 增量 + 缓存协商（2026-10-21 补丁）：
           ① ?since=<毫秒时间戳> → items 只回 foundAt 比它新的记录。面板轮询不必每次拉 3000 条全量；
              count 永远给全量命中数，所以面板上的"共 N 条"不会因为这个参数跳变。
           ② ETag 取 count + 最大 foundAt（**不含 lastUpdate**，否则每轮都变，304 永远打不中）。
              浏览器/脚本带 If-None-Match 命中就直接 304 空体，省带宽也省前端 JSON.parse。
           故意不把 since 写进 ETag：同一个资源表示，只是请求方要的切片不同，混进去会让缓存互相踢。 */
        const qs=new URLSearchParams((u.split("?")[1]||""));
        const sinceRaw=qs.get("since");
        const sinceNum=(sinceRaw==null||sinceRaw==="")?NaN:Number(sinceRaw);
        const useSince=isFinite(sinceNum)&&sinceNum>0;
        const full=rt.hits.slice(0,3000);
        const items=useSince?full.filter(function(h){ return hitFoundMs(h)>sinceNum; }):full;
        /* ETag 用 count + 最大 foundAt + 最新一条的 itemId 组成。
           加 itemId 是为了兜住"删一条又进一条、count 与时间戳恰好不变"的情况。 */
        let maxFoundAt=0;
        for(let i=0;i<rt.hits.length;i++){ const v=hitFoundMs(rt.hits[i]); if(v>maxFoundAt) maxFoundAt=v; }
        const etag='W/"h'+rt.hits.length+"-"+maxFoundAt+"-"+(rt.hits[0]&&rt.hits[0].itemId?rt.hits[0].itemId:"")+'"';
        const hdr={"content-type":"application/json; charset=utf-8","cache-control":"no-store","etag":etag};
        if(String(req.headers["if-none-match"]||"")===etag){
          res.writeHead(304,hdr);
          return res.end();
        }
        res.writeHead(200,hdr);
        return res.end(JSON.stringify({updatedAt:rt.lastUpdate,interval:cfg.intervalSeconds,nextScanAt:rt.nextScanAt,serverNow:new Date().toISOString(),
          count:rt.hits.length,since:useSince?sinceNum:null,items:items,about:ABOUT,fresh:freshInfo,
            remote:rt.remoteStatus,
            hold:{on:!!rt.holdOn,since:rt.holdSince||0,resumedAt:rt.holdResumedAt||0,bootAt:bootAt||0,mode:String(cfg.startMode||"hold")}}));
      }
  
      /* ===== 独立界面（v2026-10-20）=====
         以前这里把所有非 /__scan/* 请求反向代理到 59188（Ydisks闲鱼助手），
         再把返回的 HTML 塞一行 <script src="/__scan/inject.js">。
         现在改成：根路径直接返回自己的 panel\index.html，彻底不再依赖宿主程序。
         端口不变（还是 59288），所以原来的书签/手机访问地址都不用改。
         /__scan/* 全部在前面自己处理，走不到这里。 */
      if(u==="/"||u==="/index.html"||u.startsWith("/?")){
        let html="";
        try{ html=fs.readFileSync(path.join(ROOT,"panel","index.html"),"utf8"); }
        catch(e){ html="<h3>找不到 panel\\index.html</h3><p>"+String(e.message)+"</p>"; }
        res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"});
        return res.end(html);
      }
      /* 其余路径给个明确的 404，不再代理出去 —— 独立程序没有别的页面。
         （favicon 已经在上面单独处理，走不到这里。） */
      res.writeHead(404,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"});
      return res.end("<!DOCTYPE html><meta charset=\"utf-8\"><title>404</title>"
        +"<body style=\"font-family:system-ui;padding:40px;color:#334155\">"
        +"<h3 style=\"margin:0 0 10px\">404</h3>"
        +"<p style=\"color:#64748b\">只有一个界面：<a href=\"/\" style=\"color:#0071e3\">打开扫货监控 →</a></p></body>");
    });
    /* WebSocket 反代是给宿主程序前端用的（socket.io 之类），独立后没有宿主，整段删掉。
       留着它的唯一后果是多一个没人用的升级通道，还要处理错误，不如直接不给。 */
  
    /* 单实例保护：同时开两个监控 = 同一账号双倍请求 = 平台限流，
       表现就是"同条件拿到的商品比官方少很多"，所以这里直接拒绝第二个实例。 */
    srv.on("error",e=>{
      if(e&&e.code==="EADDRINUSE"){
        log("× 端口 "+port+" 已被占用：已经有一个监控在运行了。");
        log("  同时开两个监控会让同一个闲鱼账号被平台限流（表现：同一条件拿到的商品比官方少很多）。");
        log("  请关掉另一个监控窗口，只保留一个。");
        log("  已有界面: http://127.0.0.1:"+port+"/");
        /* 不在这里 spawn 浏览器：调用链上已经有一个实例开好界面了，
           再 spawn 只会让用户每双击一次图标就多叠一个标签页。 */
        setTimeout(()=>process.exit(2),1500);
        resolvePort(false);          /* 告诉调用方：别开浏览器了，本实例马上退 */
        return;
      }
      log("界面端口占用("+port+"): "+e.message);
      resolvePort(true);             /* 其他错误不阻塞后续流程，行为与旧版一致 */
    });
      srv.listen(port,"127.0.0.1",()=>{
        _srv = srv;
        const listenPort=(srv.address&&srv.address()&&srv.address().port)||port;
        log("界面入口: http://127.0.0.1:"+listenPort+"/");
        if(cfg.autoOpen!==false){
          try{ require("child_process").spawn("cmd",["/c","start","","http://127.0.0.1:"+listenPort+"/"],{detached:true,stdio:"ignore",windowsHide:true}).unref(); log("已自动打开浏览器"); }catch(e){}
        }
        resolvePort(true);
      });
    });
  }

  function getServer(){ return _srv; }
  function closeServer(){
    return new Promise(function(resolve){
      if(!_srv) return resolve();
      const s = _srv; _srv = null;
      try{ s.close(function(){ resolve(); }); }catch(e){ resolve(); }
    });
  }

  return { startProxy, getServer, closeServer };
}

module.exports = {
  createServer,
  readBody,
  localReqAllowed,
  requirePost
};
