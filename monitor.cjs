const path=require("path"),fs=require("fs"),http=require("http"),crypto=require("crypto"),{spawn:spawnAsync,execSync}=require("child_process");
/* 让 fetch 信任 Windows 系统证书库：加速器/企业代理会把根证书装进系统库，
   Node 默认只认自带 Mozilla 根证书，不合并就会报 unable to verify the first certificate，
   推送与公告全部失败。必须在任何 fetch 之前执行。 */
try{ require("./lib-systemca.cjs"); }catch(e){}
/* 运行组件（node + playwright）位置探测 —— 便于把整个文件夹搬到别的电脑/别的盘：
   1) 环境变量 YX_PW（可选）
   2) 本目录 runtime\playwright-driver\package（便携包自带）
   3) runtime.txt 第一行 + \playwright-driver\package
   4) 环境变量 YX_PW / runtime.txt 指定的任意位置
   不再引用 Ydisks闲鱼助手 的安装目录 —— 那是别的程序，卸载会连坐。 */
function _resolvePW(){
  const cand=[];
  if(process.env.YX_PW) cand.push(process.env.YX_PW);
  cand.push(path.join(__dirname,"runtime","playwright-driver","package"));
  try{
    const t=String(fs.readFileSync(path.join(__dirname,"runtime.txt"),"utf8")).replace(/^\uFEFF/,"").split(/\r?\n/)[0].trim();
    if(t) cand.push(path.join(t,"playwright-driver","package"));
  }catch(e){}
  /* 早先这里硬编码了 Ydisks闲鱼助手 的安装路径做兜底，现已删除 ——
     那是另一个程序的目录，对方卸载/升级就会把本程序一起带死。
     仍想复用旧目录的话，设环境变量 YX_PW=<...>\playwright-driver\package 即可。 */
  for(const c of cand){ try{ if(fs.existsSync(path.join(c,"package.json"))) return c; }catch(e){} }
  return cand[0];
}
const PW=_resolvePW();
/* 浏览器目录也从 PW 反推，不依赖任何启动脚本 export 环境变量。
   否则任何启动方式（托盘 / 直接 node monitor.cjs / 计划任务）
   都会去找 C:\Users\...\ms-playwright，然后报 Executable doesn't exist。
   显式设过环境变量的仍然优先，不自作主张覆盖。 */
if(!process.env.PLAYWRIGHT_BROWSERS_PATH){
  try{
    const b=path.join(path.dirname(path.dirname(PW)),"playwright-browsers");
    if(fs.existsSync(b)) process.env.PLAYWRIGHT_BROWSERS_PATH=b;
  }catch(e){}
}
const {chromium}=require(PW);
const ROOT=path.resolve(__dirname);
const DATA=path.join(ROOT,"data");
const CFGF=path.join(ROOT,"config.json");
const HITSF=path.join(DATA,"hits.json");
const SEENF=path.join(DATA,"seen.json");
const LOGF=path.join(DATA,"monitor.log");
const DESCCF=path.join(DATA,"desc-cache.json");
const INJECT=path.join(ROOT,"panel","inject.js");
/* 【网页图标 2026-11-03】由用户提供的原图离线生成了 icon.ico（多尺寸）与 icon-web.png，
   浏览器标签页原来没有图标（默认空白纸），现在改成这个。
   放成常量而不是每次请求现读，是因为字体图标是静态资源，读一次缓存着就够。 */
const FAVICON=path.join(ROOT,"assets","favicon.ico");
const ICONPNG=path.join(ROOT,"assets","icon-web.png");
/* 【署名 2026-11-03】版本号与作者。这两个是程序身份，不是用户配置项，所以写死成常量；
   构建时间取本文件 mtime，改一次代码自动跟着变，不用手动维护。
   下发给面板的是 /__scan/hits.json 里新增的 about 字段（见下方 payload）。 */
const APP_VERSION="1.0.0";
const APP_AUTHOR="Wethon";
let APP_BUILT="";
try{ APP_BUILT=fs.statSync(__filename).mtime.toISOString(); }catch(e){ APP_BUILT=""; }
const ABOUT={version:APP_VERSION,author:APP_AUTHOR,builtAt:APP_BUILT};
/* APP_HOST/APP_PORT 曾是宿主程序（Ydisks闲鱼助手，59188）的地址，用于反向代理。
   独立化后不再有任何对外依赖，这两个常量已删除。 */
const APPKEY="34839810";
const UA="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.7827.55 Safari/537.36";
const md5=s=>crypto.createHash("md5").update(s).digest("hex");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
/* 可中断等待：关闭时最多 250ms 内响应，不用等完整间隔 */
async function nap(ms){
  const end=Date.now()+ms;
  while(Date.now()<end){
    if(stop) return;
    await sleep(Math.min(250,end-Date.now()));
  }
}
/* 【修 BUG-N：点【停止监控】后最长要等 20 分钟才退出】
   主循环的结构是「先 nap，再检查 while(!stop)」。而限流冷却
   SCHED=[300000,600000,1200000] 最长 20 分钟，nap(preCool) 一次睡满；
   shutdown() 虽然早已把 stop 置成 true，主线程还睡在 nap 里出不来。
   表现：面板点【停止】→ 接口回执 200 → 用户以为停了 → 进程还在跑最多 20 分钟，
   期间继续发请求（更容易被平台限流）、继续写文件。
   nap 本身每 250ms 检查 stop，但那只是"提前 return"，调用方拿到返回后仍然
   继续往下跑完这一轮的日志/推送，并没有真的 break 出主循环。
   这里加一个会明确返回"该不该退出"的版本，让调用方直接 break。 */
async function napBreakable(ms){
  const end=Date.now()+ms;
  while(Date.now()<end){
    if(stop) return "stop";
    /* 【连点保护 2026-11-04】点「暂停」也立刻跳出这次等待：
       否则一轮结束后最长要睡 interval+jitter（约 7 分钟），这期间点开始/暂停都不生效，
       用户会以为按钮坏了，连点几次反而堆出更多轮。 */
    if(holdOn) return "hold";
    await sleep(Math.min(250,end-Date.now()));
  }
  return stop?"stop":(holdOn?"hold":"");
}
/* ============================================================================
 * 日志、原子 JSON 持久化、发布时间解析、列表溢出归档与缓存/垃圾清理
 * 已纯搬家拆至 src/storage.cjs（逻辑 100% 一致，支持独立单元测试）
 * ========================================================================== */
const { createStorage } = require("./src/storage.cjs");
const {
  now,
  log,
  atomicWriteFileSync,
  readJSON,
  writeJSON,
  pad2n,
  fmtPublishAt,
  parsePublishAt,
  publishMsOf,
  hitFoundMs,
  capHits,
  sweepCodeCache,
  sweepDataJunk,
  OVERFLOWF
} = createStorage({ dataDir: DATA, logFile: LOGF });

/* ============================================================================
 * 推送层 / 价格记忆（从 second-eye 移植，见 notify.cjs、price-memory.cjs）
 * ----------------------------------------------------------------------------
 * 为什么单独成文件而不是继续塞进本文件：
 *   1) 本文件已经 3991 行，再加 700 行推送逻辑会让人不敢改；
 *   2) 这两个模块必须能单独测（假 HTTP 服务器抓包），塞在 monitor.cjs 里
 *      就得连带启动 chromium，根本没法测；
 *   3) 老 notify() 只有 13 行，替换它不涉及任何扫描逻辑，隔离风险。
 * bindLogger 把本文件的 log() 注入进去，让它们的日志也进 monitor.log。
 * ========================================================================== */
const notifyLayer = require("./notify.cjs");
const priceMemory = require("./price-memory.cjs");
notifyLayer.bindLogger(log);
priceMemory.bindLogger(log);
/* 单一事实来源：让 notify.cjs 的重复抑制读价格记忆，而不是自己再存一份 */
notifyLayer.bindPriceMemory(priceMemory);


/* goofishTokenOf / goofishTokenRaw 已纯搬家至 src/browser.cjs */

/* ===== 闲鱼支持的筛选目录（全部实测验证过） ===== */
const CATALOG={
  quickFilters:[
    {key:"filterPersonal",label:"个人闲置"},
    {key:"filterAppraise",label:"验货宝"},
    {key:"gameAccountInsurance",label:"验号担保"},
    {key:"filterFreePostage",label:"包邮"},
    {key:"filterHighLevelYxpSeller",label:"超赞鱼小铺"},
    {key:"filterNew",label:"全新"},
    {key:"inspectedPhone",label:"严选"},
    {key:"filterOneKeyResell",label:"转卖"}
  ],
  /* 【2026-10-17 重新核对官网顶栏，逐项照抄】
     官网搜索页顶栏实际是 4 个控件，各有各的下拉：
       · 综合 ⌄   → 综合 / 最近活跃 / 距离最近 / 信用排序
       · 新降价   → 一个开关（只看刚降价的），不是排序项
       · 新发布 ⌄ → 最新 / 1天内 / 3天内 / 7天内 / 14天内   ← 时间档位在「新发布」里面
       · 价格 ⌄   → 价格从低到高 / 价格从高到低
     所以面板也照这个结构给三栏：排序(综合系) / 发布时间(新发布系) / 价格排序。
     之前把「新发布」当成排序里的一个选项，是错的 —— 官网没有这个选项。 */
  sorts:[
    {key:"default",label:"综合",sortField:"",sortValue:""},
    {key:"modify",label:"最近活跃",sortField:"modify",sortValue:"desc"},
    {key:"credit",label:"信用排序",sortField:"credit",sortValue:"credit_desc"}
  ],
  /* 「价格」下拉：和发布时间可以同时用（价格排序 + 时间过滤） */
  priceSorts:[
    {key:"",label:"不限",sortField:"",sortValue:""},
    {key:"priceAsc",label:"价格从低到高",sortField:"price",sortValue:"asc"},
    {key:"priceDesc",label:"价格从高到低",sortField:"price",sortValue:"desc"}
  ],
  /* 热门城市（点一下即用） */
  hotCities:[
    {label:"北京",province:"北京",city:""},{label:"上海",province:"上海",city:""},
    {label:"广州",province:"广东",city:"广州"},{label:"深圳",province:"广东",city:"深圳"},
    {label:"杭州",province:"浙江",city:"杭州"},{label:"天津",province:"天津",city:""},
    {label:"武汉",province:"湖北",city:"武汉"},{label:"成都",province:"四川",city:"成都"},
    {label:"重庆",province:"重庆",city:""},{label:"南京",province:"江苏",city:"南京"},
    {label:"苏州",province:"江苏",city:"苏州"},{label:"东莞",province:"广东",city:"东莞"},
    {label:"西安",province:"陕西",city:"西安"},{label:"佛山",province:"广东",city:"佛山"},
    {label:"长沙",province:"湖南",city:"长沙"},{label:"郑州",province:"河南",city:"郑州"}
  ],
  /* 按大区整理的完整省市（含区县）；由 regions.json 注入，见 initCatalog() */
  regionGroups:[],
  /* 兼容旧字段：所有省名 */
  provinces:[],
  /* 「新发布」下拉里的时间档，文字与闲鱼网页版逐字一致：最新 / 1天内 / 3天内 / 7天内 / 14天内 */
  publishDays:[{v:0,label:"最新"},{v:1,label:"1天内"},{v:3,label:"3天内"},{v:7,label:"7天内"},{v:14,label:"14天内"}],
  /* 卖家信用：取自搜索结果标签，本地过滤 */
  credits:[{v:"",label:"不限"},{v:"极好",label:"信用极好"},{v:"优秀",label:"信用优秀及以上"},{v:"良好",label:"信用良好及以上"}],
  /* 品类：决定 localFilter 走哪一套闸门（v2026-11-02）
     phone   = 手机数码：原有的品牌/版本/容量/机型词/配件词五道闸门全开（老行为，默认）
     generic = 通用：只要关键词/价格/地区/信用/屏蔽词，不做机型、容量、配件判断
     加这一档的直接原因：keyword=显卡 时，标题永远命中不了 DEVICE_KEYS，
     30 条里 30 条被判「非目标品类」丢掉 —— 不是没货，是闸门只认识手机。 */
  categories:[
    {v:"phone",label:"手机数码"},
    {v:"generic",label:"通用"}
  ],
  /* 以下三项为本地标签筛选：直接匹配商品标题里的品牌/容量/版本 */
  brands:[
    {v:"apple",label:"Apple/苹果",k:["apple","苹果","iphone","ipad","macbook","airpods","imac","iwatch"]},
    {v:"huawei",label:"华为",k:["华为","huawei"]},
    {v:"honor",label:"荣耀",k:["荣耀","honor"]},
    {v:"xiaomi",label:"小米/红米",k:["小米","xiaomi","redmi","红米"]},
    {v:"oppo",label:"OPPO",k:["oppo"]},
    {v:"vivo",label:"vivo/iQOO",k:["vivo","iqoo"]},
    {v:"samsung",label:"三星",k:["三星","samsung","galaxy"]},
    {v:"oneplus",label:"一加",k:["一加","oneplus"]},
    {v:"realme",label:"真我",k:["realme","真我"]},
    {v:"meizu",label:"魅族",k:["魅族","meizu"]},
    {v:"nubia",label:"努比亚/红魔",k:["努比亚","nubia","红魔"]},
    {v:"sony",label:"索尼",k:["索尼","sony","xperia"]},
    {v:"nokia",label:"诺基亚",k:["诺基亚","nokia"]},
    {v:"zte",label:"中兴",k:["中兴","zte"]},
    {v:"google",label:"Google",k:["google","pixel","谷歌"]}
  ],
  storages:[
    {v:64,label:"64G"},{v:128,label:"128G"},{v:256,label:"256G"},
    {v:512,label:"512G"},{v:1024,label:"1T"}
  ],
  versions:[
    {v:"cn",label:"国行",k:["国行","行货"]},
    {v:"hk",label:"港版",k:["港版","港行"]},
    {v:"us",label:"美版",k:["美版"]},
    {v:"jp",label:"日版",k:["日版"]},
    {v:"kr",label:"韩版",k:["韩版"]},
    {v:"eu",label:"欧版",k:["欧版"]}
  ]
};

/* 完整省市区（由 regions.json 提供；缺文件则退化为仅省份） */
const REGIONF=path.join(ROOT,"regions.json");
const REGIONS=readJSON(REGIONF,[]);

/* ============================================================================
 * 地区反查、本地商品过滤、词命中统计与商贩识别计算
 * 已纯搬家拆至 src/filter.cjs（逻辑 100% 一致，独立可测）
 * ========================================================================== */
const WORDF=path.join(DATA,"word-hits.json");
let _getFilterTreeCache = () => ({});
const { createFilter } = require("./src/filter.cjs");
const {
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
} = createFilter({
  regions: REGIONS,
  catalog: CATALOG,
  getCfg: () => cfg,
  getSellerBlocked: (it) => sellerBlocked(it),
  getHits: () => hits,
  getSellerBlocklist: () => sellerBlocklist,
  getSellerProfiles: () => sellerProfiles,
  getFilterTreeCache: () => _getFilterTreeCache(),
  publishMsOf,
  log,
  initialWordHits: readJSON(WORDF, {})
});

const descCache=readJSON(DESCCF,{});
const cfg=readJSON(CFGF,{tasks:[],intervalSeconds:90,jitterSeconds:30,port:59288,publishTimeOffsetHours:0,maxDescPerRound:15});
if(cfg.maxDescPerRound==null) cfg.maxDescPerRound=15;
if(cfg.maxPages==null) cfg.maxPages=2;
if(cfg.showExistingOnFirstRun==null) cfg.showExistingOnFirstRun=true;
if(cfg.publishTimeOffsetHours==null) cfg.publishTimeOffsetHours=0;
/* 【修「筛选出来的都是前几天的商品」根因 A】基线补货的时效闸门（小时）。
   0 = 关闭闸门（回到旧行为：把 50 页里所有在售都收进面板）。 */
if(cfg.seedMaxAgeHours==null) cfg.seedMaxAgeHours=24;
/* 【新增】常规轮每轮翻几页。1 = 旧行为（只看第 1 页 30 条）。
   实测「苹果 / 广西桂林 / ≤500 / 256+512G」这个条件下，30 条过完价格+品牌+容量+屏蔽词
   常常只剩 2-5 条可用；货源又集中在少数翻新大户手里（前 30 条里二十几条是同一卖家），
   翻 1 页等于每轮只盯这一个人 —— 这是"命中不全面、有漏"的主要来源。
   3 页 = 90 条，覆盖度够用，且限流时仍会被压回 1 页。 */
if(cfg.incrementalPages==null) cfg.incrementalPages=3;
/* 【新增】新命中的发布时效闸门（小时）。发布时间早于这个值的一律只登记 seen、不进 hits。
   0 = 关闭（回到旧行为：翻到几条就报几条，包括几天前的历史在售）。
   监控的语义是「抓新上架」，不是「抓所有在售」，所以默认 24 小时。 */
if(cfg.freshMaxAgeHours==null) cfg.freshMaxAgeHours=24;
/* 【新增】占位价阈值（元）。价格 ≤ 该值且标题带 定金/预售/代购/拍下 等话术的判定为占位价丢弃。
   0 = 关闭。实测混进来的「iPhone Duo 256GB 星光白…苹果官方订单」标价 ¥1，
   它轻松通过 maxPrice 上限，还会在"价格从低到高"里永远霸榜。 */
if(cfg.placeholderPriceMax==null) cfg.placeholderPriceMax=10;
/* 【新增】容量严格模式。false（默认）= 标题和平台标签都没写容量时放行；
   true = 看不出容量就丢（旧行为）。
   背景：旧版把「看不出容量」直接当「容量不符」丢掉，实测一轮 88 条里有 67 条栽在这条规则上，
   而其中绝大多数只是卖家标题没写 256G —— 这是用户反馈"命中不完全、有漏"的最大单一来源。
   需要严格筛的时候在面板里勾上即可。 */
if(cfg.storageStrict==null) cfg.storageStrict=false;
/* 【新增】停机空窗补抓：程序停过一段时间（关机/睡眠/手动关掉）后，
   重启时把断档那段往回扫回来，而不是只看最新 30 条。
   catchupMinGapHours = 池子最新比水位线新多少小时才认为断过档（默认 2，0=关闭补抓）
   catchupMaxPages    = 每轮最多往回补几页（默认 12） */
if(cfg.catchupMinGapHours==null) cfg.catchupMinGapHours=2;
if(cfg.catchupMaxPages==null) cfg.catchupMaxPages=4;
/* catchupPageGapMs = 空窗补抓时页间隔毫秒（默认 3500）。
   补抓是「往回翻历史」，请求比正常增量密得多，间隔太小最容易把账号送进风控。
   2026-11-05 实测：间隔 1600ms、单轮 12 页连翻，一小时就把账号打成「必须过滑块」。 */
if(cfg.catchupPageGapMs==null) cfg.catchupPageGapMs=3500;
/* catchupMaxGapHours = 空窗超过这么多小时就不再往回细补（默认 24，0=不限制）。
   停机两三天后那批历史货早卖出去了，为了它们连翻几十页纯属给账号找风控。
   超过上限时直接把水位线推到最新，只从「现在」往后按增量扫。 */
if(cfg.catchupMaxGapHours==null) cfg.catchupMaxGapHours=24;
/* catchupSilent = 空窗补抓货是否静默收录（默认 true）：true=只进列表不推送，false=当新命中推送 */
if(cfg.catchupSilent==null) cfg.catchupSilent=true;
/* bootPushMaxAgeHours = 重启后第一轮，发布超过这么多小时的积压货只进列表不推送（默认 2，0=不限制）
   bootPushMaxCount    = 重启以来积压货累计最多推几条，按综合分取前 N（默认 15，0=不限制）
   这两个只管「进程启动后的第一轮」，之后每轮照旧，与 catchupSilent / showExistingOnFirstRun 完全独立。 */
if(cfg.bootPushMaxAgeHours==null) cfg.bootPushMaxAgeHours=2;
if(cfg.bootPushMaxCount==null) cfg.bootPushMaxCount=15;
/* 【连点保护】resumeMinGapSec = 点「开始监控」时，距上一轮开始不足这么多秒就不立刻开跑，
   而是顺延到「上一轮开始 + 这么多秒」。默认 180（3 分钟），0 = 关闭保护。
   动机：每点一次「开始监控」= 立刻发一轮请求；1 分钟内连点 5 次 ≈ 10~65 页连发，
   正好撞上代码注释里记的「3~4 页连发从没触发限流，第 5 页才被挤爆」。 */
if(cfg.resumeMinGapSec==null) cfg.resumeMinGapSec=180;
/* 【启动待命 2026-11-04】startMode = 启动后是否立刻开扫。
   "hold"（默认）= 启动后只开浏览器、还原 cookie、**不发任何搜索请求**，等用户点「▶ 开始监控」才发第一个；
   "auto"        = 老行为，启动即扫。
   动机：一启动就连续翻页，用户只是想看看/改条件时账号已经在被翻页了；改完条件再重启又是一串请求。
   待命期间只调 ensurePage()（把登录 cookie 还原进浏览器），完全不碰 mtop 搜索接口。 */
cfg.startMode=(String(cfg.startMode||"")==="auto")?"auto":"hold";
/* 【远程停用公告 2026-11-05】remoteStatusUrl = 开发者放的一个公开状态文件（如 GitHub raw 的 STATUS.json）。
   空 = 关闭。程序启动时 + 每隔几小时检查一次，读到 status:"down" 就自动暂停扫描并在面板弹红条，
   并推一条告警到手机；status:"notice" 只提示不停用；读不到 / 格式错 / status:"ok" 都当正常。 */
if(cfg.remoteStatusUrl==null) cfg.remoteStatusUrl="";
if(cfg.autoBlockHardShops==null) cfg.autoBlockHardShops=true;
/* 【夜间自动降频】默认 00:00–07:00 放慢到 18 分钟（1080 秒）一轮，避免深夜无人上新却连续刷新触发 baxia 滑块 */
if(cfg.nightSlowEnabled==null) cfg.nightSlowEnabled=true;
if(cfg.nightStartHour==null) cfg.nightStartHour=0;
if(cfg.nightEndHour==null) cfg.nightEndHour=7;
if(cfg.nightIntervalSeconds==null) cfg.nightIntervalSeconds=1080;
const seen=readJSON(SEENF,{});
let hits=readJSON(HITSF,[]);
/* 面板上的"标记看过/恢复未读"是高频小改动：合并 300ms 内的多次点击只落盘一次，
   避免同步写文件在点击瞬间卡住事件循环（记录多时写盘要几十毫秒）。 */
let hitsWriteTm=null, hitsWriteDirty=false;
function scheduleHitsWrite(){
  hitsWriteDirty=true;
  if(hitsWriteTm) return;
  hitsWriteTm=setTimeout(function(){
    hitsWriteTm=null;
    if(!hitsWriteDirty) return;
    hitsWriteDirty=false;
    try{ writeJSON(HITSF,hits); }catch(e){ log("写记录失败: "+e.message); }
  },300);
}
/* 退出前同步刷盘：把防抖中尚未落盘的 hits 与脏的价格记忆/通知状态一次性写完，防最后几秒操作丢失。 */
function flushPendingWrites(){
  try{
    if(hitsWriteTm){ clearTimeout(hitsWriteTm); hitsWriteTm=null; }
    if(hitsWriteDirty){
      hitsWriteDirty=false;
      writeJSON(HITSF,hits);
    }
  }catch(e){}
  try{ priceMemory.save(); }catch(e){}
  try{ notifyLayer.saveState(); }catch(e){}
}
let baselineDone=Object.keys(seen).length>0;
let lastUpdate=new Date().toISOString();
/* 新鲜度体检：本轮接口给的最新发布时间、登录态。用来一眼看出是不是被风控降级了
   freshInfo.perTask 按任务分别记录；顶层字段（newestAgoMinutes/degraded/scope）取"最差"的那个任务，
   保证老版本面板只读顶层字段也能正常工作。 */
let freshInfo={newestAt:null,newestAgoMinutes:null,scannedAt:null,loginUnb:null,degraded:false,note:"",scope:"",narrowScope:false,perTask:[]};
/* 接口连续失败计数：_m_h5_tk（签名 token）过期时 sign 会算出错，接口只回 FAIL_*。
   连续 2 轮失败 → 在面板上明确提示重新扫码登录，避免"以为在扫、其实什么都没拿到"。 */
let tokenFail=0, tokenWarn=false;
/* 【BUG-R】签名被拒（FAIL_SYS_ILLEGAL_ACCESS）单独计数：
   它跟"token 过期"和"平台限流"都不是一回事 —— 是 sign 用的 _m_h5_tk 取错了域。
   单独计数是为了在日志里给出准确指引，而不是把用户往"等风控"或"重扫码"上带。 */
let signFailRounds=0;
/* 【网络类错误分级 2026-11-04】
   合盖睡眠 / 切 WiFi / 拔网线 / 网卡驱动重载，都会让 page.goto 抛下面这些 ERR_*。
   这类错误和「登录失效」「签名被拒」性质完全不同：它跟账号一点关系都没有，
   只要网络回来就自己好，通常几十秒。以前它和真故障一样挂红字横幅，用户以为程序坏了。
   现在：第 1 轮只记一条灰色软提示（面板不刺眼），连续 2 轮才升级成红字。
   注意：这里【不】动告警（手机推送）—— checkAlerts 的 ALERT_NEED_ROUNDS=2 已经覆盖，
   而且 tokenFail 本来就在 apiFail 判据里被清零，不会误报「token 过期」。 */
const NET_ERR_RE=/net::ERR_INTERNET_DISCONNECTED|net::ERR_NAME_NOT_RESOLVED|net::ERR_NETWORK_CHANGED|net::ERR_NETWORK_IO_SUSPENDED|net::ERR_CONNECTION_RESET|net::ERR_CONNECTION_REFUSED|net::ERR_CONNECTION_TIMED_OUT|net::ERR_ADDRESS_UNREACHABLE|net::ERR_PROXY_CONNECTION_FAILED|net::ERR_TIMED_OUT|net::ERR_ABORTED|getaddrinfo ENOTFOUND|getaddrinfo EAI_AGAIN|fetch failed \(ECONNRESET\)|fetch failed \(ENOTFOUND\)|fetch failed \(ETIMEDOUT\)|Timeout 20000ms exceeded|Timeout 35000ms exceeded/i;
let netErrRounds=0;
/* 【2026-11-05 自动重建浏览器会话】
   现象：接口一直返回 SUCCESS，但最新一条永远停在 6 小时前，翻多少页都一样。
   实测（_re_probe 里 6 组对照）：不是 bx 令牌缺失、不是排序字段、不是地区、不是 headless、
   也不是拦截改写本身 —— 而是本进程长期持有的 browser-profile 里那张 _m_h5_tk 到了临界
   （cookie_health.cjs 实测剩余 0 天），sign 仍能算过，但平台走缓存分支给降级数据。
   每新建一个 context、重新 addCookies，平台会顺手发一张新 _m_h5_tk，数据立刻变回 10 分钟前。
   所以：连续若干轮都是旧数据 → 主动关掉上下文重开一次，让 baxia 重新生成令牌。
   只重建会话，不重登、不改任何筛选条件。 */
const STALE_MIN_AGO=300;          /* 最新一条超过 5 小时 = 本轮判定为旧数据 */
const STALE_ROUNDS_TO_REBUILD=3;  /* 连续这么多轮旧数据才动手，避免偶发抖动误触发 */
const SESSION_REBUILD_MAX=3;      /* 一次运行最多重建 3 次，防止和平台死磕 */
/* staleRounds / sessionRebuilds 已归 bstate（src/browser.cjs）统一管理 */
function isNetErr(msg){ return NET_ERR_RE.test(String(msg||"")); }
/* 把一句很长的 playwright 报错压成人能读的一句话：
   原文形如「打开搜索页失败: page.goto: net::ERR_INTERNET_DISCONNECTED at https://…\nCall log:\n  - navigating to …」
   面板只需要知道「断网了」，不需要那一坨调用栈。 */
function netErrBrief(msg){
  const m=String(msg||"");
  if(/ERR_INTERNET_DISCONNECTED/i.test(m)) return "网络已断开";
  if(/ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN/i.test(m)) return "DNS 解析失败（网络未就绪）";
  if(/ERR_NETWORK_CHANGED/i.test(m)) return "网络切换中";
  if(/ERR_NETWORK_IO_SUSPENDED/i.test(m)) return "系统睡眠导致网络挂起";
  if(/ECONNRESET|ERR_CONNECTION_RESET/i.test(m)) return "连接被重置";
  if(/ETIMEDOUT|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/i.test(m)) return "连接超时";
  if(/ERR_CONNECTION_REFUSED/i.test(m)) return "连接被拒绝";
  if(/Timeout \d+ms exceeded/i.test(m)) return "页面打开超时";
  if(/ERR_ABORTED/i.test(m)) return "页面加载被打断";
  return "网络异常";
}
/* 平台限流（RGV587「哎哟喂，被挤爆啦」/ FAIL_SYS_USER_VALIDATE 等）：
   请求太频或同一账号多进程同时扫，风控会限流 —— 表现可能是直接报错，
   也可能是"少返"（一页本该 30 条只回几条），结果看起来像"程序没数据"。
   命中后指数退避：60s → 120s → 240s → 480s（最多 8 分钟），期间不再硬扫。 */
let throttle={level:0,until:0,reason:"",at:null,count:0};
/* 下一轮开扫的预计时间，给面板做"距下次刷新 mm:ss"倒计时 */
let nextScanAt=null;
/* 【启动待命 2026-11-04】holdOn=true 表示「已就绪但一个搜索请求都不发」。
   落盘到 data\scan-hold.json，面板和托盘据此渲染按钮、guard 据此知道进程还活着（端口照常在听）。 */
const HOLDF=path.join(DATA,"scan-hold.json");
let holdOn=false;
let holdSince=0;
let holdResumedAt=0;
/* 【连点保护 2026-11-04】点「开始监控」时若距上一轮开始太近，顺延到这个时刻再开跑。
   0 = 没有待顺延。放这里是因为 holdSet / resume 路由 / 主循环都要读它。 */
let resumeNotBefore=0;
function holdSave(){
  try{ writeJSON(HOLDF,{hold:!!holdOn,since:holdSince||0,resumedAt:holdResumedAt||0,mode:String(cfg.startMode||"hold"),at:new Date().toISOString()}); }catch(e){}
}
function holdSet(on,by){
  const was=holdOn;
  const next=!!on;
  /* 幂等：状态没变就什么都不做（不重复写盘、不重复打日志）。
     面板 60 秒轮询一次 hits.json，若这里不判，重复点按钮会刷出一堆同样的日志。 */
  if(was===next) return holdOn;
  holdOn=next;
  if(holdOn){ holdSince=Date.now(); }
  else { holdResumedAt=Date.now(); holdSince=0; }
  holdSave();
  if(was!==holdOn){
    if(holdOn){
      const needRelogin=/登录|过期|扫码/.test(String(by||""));
      if(needRelogin) log("⏸ 已进入待命（"+String(by)+"）：不会发出任何搜索请求。请先在面板点【登录 / 换号】重新扫码，再点「▶ 开始监控」。");
      else log("⏸ 已进入待命：不会发出任何搜索请求。点面板「▶ 开始监控」或托盘「开始监控」继续（登录态已就绪，点一下立刻开始）。");
    }
    else log("▶ 已解除待命（"+(by||"手动")+"），开始扫描。");
  }
  return holdOn;
}
let writeRound=0;   /* 无变化时的写盘兜底计数 */
const TASK_STATUS={};   /* 每个任务最近一轮的体检结果 */

/* 【体检状态 2026-10-29】给 面板「体检」按钮 / GET /__scan/selfcheck 用的几个即时量。
   为什么不用现成的 freshInfo：freshInfo 是"每轮扫描结束时"才写的快照，而且顶层字段取
   "最差的那个任务"。用户点「体检」时想知道的是"现在到底什么情况"，包括：
   最后一轮什么时候跑的、有没有报错、内核版本是多少 —— 这些 freshInfo 里都没有。 */
let lastRoundAt=0;          /* 最后一轮 scanOnce 开始的时刻 */
let lastRoundDoneAt=0;      /* 最后一轮 scanOnce 结束的时刻（含异常） */
let lastRoundErr="";        /* 最后一轮 scanOnce 抛出的异常原文（空 = 正常） */
let lastRoundFresh=0;       /* 最后一轮新命中条数 */
let lastRoundSeeded=0;      /* 最后一轮基线补货条数 */
let bootAt=Date.now();      /* 进程启动时刻，用于算运行时长 */
/* 轮次号在启动 IIFE 里声明（let round=0），http 接口那层看不到它 ——
   这里单独镜像一份模块级变量，主循环每轮同步，体检端点读这个。 */
let roundNo=0;
let stop=false;
/* ============================================================================
 * 浏览器会话、Cookie、独立扫码登录、单页排队锁、搜索与详情抓取
 * 已纯搬家拆至 src/browser.cjs（逻辑 100% 一致，纯工具独立可测）
 * ========================================================================== */
const { createBrowser, goofishTokenOf, goofishTokenRaw, loginDetailOf } = require("./src/browser.cjs");
const browserMod = createBrowser({
  chromium,
  dataDir: DATA,
  appKey: APPKEY,
  ua: UA,
  catalog: CATALOG,
  getCfg: () => cfg,
  getFreshInfo: () => freshInfo,
  getThrottle: () => throttle,
  getDescCache: () => descCache,
  setNextScanAt: (v) => { nextScanAt = v; },
  readJSON,
  writeJSON,
  atomicWriteFileSync,
  fmtPublishAt,
  sleep,
  log,
  staleRoundsToRebuild: STALE_ROUNDS_TO_REBUILD,
  sessionRebuildMax: SESSION_REBUILD_MAX
});
const {
  state: bstate,
  COOKIEF,
  LOGINPROF,
  LASTREQF,
  FILTERTREEF,
  withPageLock,
  restoreCookies,
  saveCookies,
  loginSessClose,
  loginSessStart,
  loginSessQr,
  loginSessFinish,
  closeBrowserQuiet,
  closeBrowserFireAndForget,
  clearBrowserCookies,
  bringPageToFront,
  screenshotPage,
  hardRebuildSession,
  ensurePage,
  checkLogin,
  pageLooksChallenged,
  pageLooksLoggedOut,
  trySilentSessionRefresh,
  buildRequest,
  filterTreeLoad,
  filterTreeSave,
  filterTreeStore,
  detectShortfall,
  detectShortfallForBaseline,
  callSearch,
  fetchDesc,
  getDesc,
  hasStaleBrowsers,
  killByProfileAsync
} = browserMod;
_getFilterTreeCache = () => (bstate && bstate.filterTreeCache) || {};

/* ===== 卖家主页预览（点「看主页」在面板里核对，别误判）=====
   为什么要有：第三路信号（主页件数/简介）是自动判的，判错了就会把个人卖家误当商贩屏蔽掉。
   光看「主页 75 件」这个数字不够 —— 得能一眼看到这个号在卖什么，才好下决定。

   ---- 走过的弯路（别再走回去）----
   最初想直接打开 https://www.goofish.com/personal?userId=... 截整页长图。
   实测：① cookie 注入成功、页面也确实是登录态，但打开个人主页必弹 baxia 滑块验证
   （「亲，请拖动下方滑块完成验证」，z-index 2147483647 全屏遮罩），截出来是一张
   灰掉的验证窗；② 想绕开就改用页面里的 mtop 接口
   （mtop.idle.web.user.page.head / mtop.idle.web.xyh.item.list），
   结果在「刚打开首页还没产生搜索流量」的会话里一律 TIMEOUT::接口超时。
   → 这条路要能跑通，就得每次替用户拖滑块，那是拿账号去赌，不做。

   ---- 现在的做法 ----
   不访问闲鱼，直接用【程序自己已经抓到的数据】拼一张「这个卖家在卖什么」的清单：
     · hits 里属于这个卖家的所有商品（标题/价格/地区/发布时间/图片/直链）
     · 已抓到的 sellerProfiles（宝贝总数/评价数/等级/持证/简介）
   好处：零风控风险、零等待（<50ms）、点开立刻能看、还能直接点进商品。
   局限（前端有说明）：只能看到「他的商品曾经进过你的筛选条件」的那部分。
   想看完整主页，面板里给了「在闲鱼打开」直链，用户自己浏览器点（那时他自己过滑块）。 */
function sellerPreviewOf(sid,name){
  const key=String(sid||"");
  const nm=String(name||"");
  /* 从 hits 和屏蔽名单的 hidden 里一起找 —— 已经被屏蔽的卖家，货全在 hidden 里 */
  const pool=[];
  (hits||[]).forEach(function(h){ pool.push(h); });
  for(const k in sellerBlocklist){
    const e=sellerBlocklist[k];
    if(Array.isArray(e&&e.hidden)) e.hidden.forEach(function(h){ pool.push(h); });
  }
  const mine=[];
  const seenId={};
  pool.forEach(function(h){
    if(!h) return;
    const hitSid=key&&String(h.sellerId||"")===key;
    const hitNm=!key&&nm&&String(h.seller||"")===nm;
    if(!hitSid&&!hitNm) return;
    if(h.itemId&&seenId[h.itemId]) return;
    if(h.itemId) seenId[h.itemId]=1;
    mine.push(h);
  });
  mine.sort(function(a,b){ return (Number(b.publishTime)||0)-(Number(a.publishTime)||0); });
  const prof=sellerProfiles[key]||null;
  const bl=sellerBlocklist[key]||null;
  /* 价格分布：用户判断"是不是同行"最有用的一条线索 ——
     个人闲置通常就一两件、价格零散；商贩会有一堆同型号、价格成阶梯。 */
  const prices=mine.map(function(h){ return Number(h.price); }).filter(function(n){ return isFinite(n)&&n>0; });
  const itemIds=[];
  const seenTitle={};
  mine.forEach(function(h){
    const t=String(h.title||"").replace(/\s+/g,"").slice(0,30);
    if(t&&!seenTitle[t]){ seenTitle[t]=1; itemIds.push(t); }
  });
  return {
    ok:true,
    sellerId:key, name:(bl&&bl.name)||(mine[0]&&mine[0].seller)||nm,
    blocked:!!bl,
    /* 主页侧的真实情况（可能为 null = 还没抓到） */
    shop:prof?{items:prof.items,rates:prof.rates,lvl:prof.lvl,bq:prof.bq,intro:prof.intro,at:prof.at}:null,
    /* 我们手里有的货 */
    count:mine.length,
    priceMin:prices.length?Math.min.apply(null,prices):null,
    priceMax:prices.length?Math.max.apply(null,prices):null,
    /* 同款重复度：超过 3 条同名（去掉价格和成色）基本就是批量出货 */
    dupTitles:itemIds.length,
    items:mine.slice(0,60).map(function(h){
      return {itemId:h.itemId,title:h.title,price:h.price,priceText:h.priceText,
        area:h.area,publishTime:h.publishTime,pic:h.pic,url:h.url,
        sellerRate:h.sellerRate,foundAt:h.foundAt};
    })
  };
}

/* 浏览器可见性 / ensurePage / hardRebuildSession / loginDetailOf / checkLogin 已纯搬家至 src/browser.cjs */

/* ============================================================================
 * 核心扫货调度、分轮基线、停机空窗补抓、商贩名单与告警公告
 * 已纯搬家拆至 src/scanner.cjs（逻辑 100% 一致，独立可测）
 * ========================================================================== */
const { createScanner, effectiveInterval } = require("./src/scanner.cjs");
const scannerMod = createScanner({
  DATA, DESCCF, HITSF, SEENF, WORDF,
  CATALOG, TASK_STATUS,
  cfg, freshInfo, bstate, throttle, seen, descCache,
  notifyLayer, priceMemory,
  rt: {
    get baselineDone(){ return baselineDone; }, set baselineDone(v){ baselineDone=v; },
    get hits(){ return hits; }, set hits(v){ hits=v; },
    get lastUpdate(){ return lastUpdate; }, set lastUpdate(v){ lastUpdate=v; },
    get netErrRounds(){ return netErrRounds; }, set netErrRounds(v){ netErrRounds=v; },
    get signFailRounds(){ return signFailRounds; }, set signFailRounds(v){ signFailRounds=v; },
    get tokenFail(){ return tokenFail; }, set tokenFail(v){ tokenFail=v; },
    get tokenWarn(){ return tokenWarn; }, set tokenWarn(v){ tokenWarn=v; },
    get writeRound(){ return writeRound; }, set writeRound(v){ writeRound=v; },
    get holdOn(){ return holdOn; },
    get stop(){ return stop; }
  },
  log, readJSON, writeJSON, capHits, parsePublishAt, publishMsOf,
  sleep, nap, isNetErr, netErrBrief, holdSet,
  withPageLock, ensurePage, callSearch, getDesc, saveCookies, checkLogin,
  closeBrowserQuiet, bringPageToFront, screenshotPage, pageLooksChallenged,
  pageLooksLoggedOut,
  trySilentSessionRefresh,
  detectShortfall, detectShortfallForBaseline,
  localFilter, blockWordsOf, computeSellerSuspects,
  sellerIntroLooksShop, sellerNameLooksShop,
  resetDropStats, noteDrop, dropStatsLine, dropPassLine,
  noteWordHit, pruneWordHits, getWordHits,
  setSellerBlockSilent, getSellerBlockSilentCount
});
const {
  __seedPending,
  deepState,
  sellerBlocklist,
  sellerProfiles,
  getRemoteStatus,
  regionLabel,
  condLabel,
  rebaselineNow,
  markTasksNeedDeep,
  sellerBlockSave,
  sellerBlockClearHidden,
  sellerBlocked,
  sellerBlockAdd,
  sellerBlockDel,
  probeSellerProfilesRound,
  updateSellerSuspects,
  descPass,
  pruneSeen,
  notifyConfigForPanel,
  mergeNotifyConfig,
  notify,
  notifyRetryLoad,
  sigOfTask,
  seedAgeKeep,
  writeExitMark,
  scanOnce,
  publishFreshInfo,
  clearStaleLoginErrors,
  checkRemoteStatus,
  collectAlerts,
  sendAlert,
  checkAlerts
} = scannerMod;

/* ===== 反向代理 + 注入 + 配置接口 ===== */
/* 用 regions.json 数据填充 CATALOG */
(function initCatalog(){
  if(!Array.isArray(REGIONS)||!REGIONS.length) return;
  CATALOG.regionGroups=REGIONS;
  const names=[];
  REGIONS.forEach(function(g){ (g.list||[]).forEach(function(p){ names.push(p.p); }); });
  CATALOG.provinces=names;
  let c=0,a=0; REGIONS.forEach(function(g){ (g.list||[]).forEach(function(p){ c+=(p.c||[]).length; (p.c||[]).forEach(function(x){ a+=(x.a||[]).length; }); }); });
  log("地区数据已加载: "+names.length+" 省 / "+c+" 市 / "+a+" 区县");
})();

/* injectIntoHtml() 已删除（v2026-10-20 独立化）：
   它当年只干一件事 —— 把 <script src="/__scan/inject.js"> 塞进宿主程序返回的 HTML 里。
   现在根路径直接吐自己的 panel\index.html，页面里已经写好了 script 标签，不再需要注入。 */
/* 【2026-11-29 读请求体加安全上限】最多读 4MB，防异常大包撑爆内存或断连导致 Promise 永不结束。 */
/* ============================================================================
 * 本地 59288 面板 HTTP 服务、/__scan/* 接口与安全护栏
 * 已纯搬家拆至 src/server.cjs（逻辑 100% 一致，支持独立 HTTP 集成测试）
 * ========================================================================== */
const { createServer, readBody, localReqAllowed, requirePost } = require("./src/server.cjs");
const serverMod = createServer({
  ROOT, DATA, CFGF, HITSF, COOKIEF, INJECT, FAVICON, ICONPNG, PW,
  ABOUT, CATALOG, bootAt,
  cfg, freshInfo, bstate, throttle, seen, descCache,
  sellerBlocklist, sellerProfiles, deepState, __seedPending,
  chromium, notifyLayer, priceMemory,
  rt: {
    get hits(){ return hits; }, set hits(v){ hits=v; },
    get nextScanAt(){ return nextScanAt; }, set nextScanAt(v){ nextScanAt=v; },
    get resumeNotBefore(){ return resumeNotBefore; }, set resumeNotBefore(v){ resumeNotBefore=v; },
    get holdOn(){ return holdOn; },
    get holdSince(){ return holdSince; },
    get holdResumedAt(){ return holdResumedAt; },
    get roundNo(){ return roundNo; },
    get lastRoundAt(){ return lastRoundAt; }, set lastRoundAt(v){ lastRoundAt=v; },
    get lastRoundDoneAt(){ return lastRoundDoneAt; },
    get lastRoundErr(){ return lastRoundErr; },
    get lastRoundFresh(){ return lastRoundFresh; },
    get lastRoundSeeded(){ return lastRoundSeeded; },
    get lastUpdate(){ return lastUpdate; },
    get tokenFail(){ return tokenFail; },
    get tokenWarn(){ return tokenWarn; },
    get signFailRounds(){ return signFailRounds; },
    get netErrRounds(){ return netErrRounds; },
    get stop(){ return stop; },
    get remoteStatus(){ return getRemoteStatus(); }
  },
  log, writeJSON, hitFoundMs, nap, withPageLock,
  callSearch, checkLogin, clearBrowserCookies, ensurePage, filterTreeLoad,
  getWordHits, holdSet, localFilter, dropStatsLine, resetDropStats,
  snapshotWordHits, restoreWordHits, setSellerBlockSilent,
  loginSessClose, loginSessFinish, loginSessQr, clearStaleLoginErrors,
  mergeNotifyConfig, notifyConfigForPanel, notify, notifyRetryLoad,
  rebaselineNow, scheduleHitsWrite, shutdown, sigOfTask,
  sellerBlockAdd, sellerBlockClearHidden, sellerBlockDel, sellerBlockSave,
  sellerBlocked, sellerPreviewOf, updateSellerSuspects
});
const { startProxy } = serverMod;

/* 启动自检：如果上一次运行的日志末尾还在被限流，先静默 5 分钟再试探。
   原因：限流是"滑动窗口"，冷却期内每试探一次就把窗口往后推，越试越久。 */
function seedThrottleFromLog(){
  try{
    const lines=fs.readFileSync(LOGF,"utf8").trim().split(/\r?\n/).slice(-60);
    let lastPunishAt=0;
    for(const l of lines){
      if(!/RGV587|被挤爆|被平台限流/.test(l)) continue;
      /* 【修 BUG-M：端口占用提示被当成"正在被限流"】
         单实例保护那句提示（EADDRINUSE 分支）写的是
         「同时开两个监控会让同一个闲鱼账号被平台限流（表现：…少很多）」，
         里面有"被平台限流"四个字，正好命中上面的正则。
         后果：只要上一次运行是因为端口被占而退出的（用户双击两次图标、或换了新版本旧进程没退干净），
         下次正常启动就会读到这一行，判定「上次限流发生在 0 分钟前」→ 静默 300 秒才扫第一轮，
         用户看到的就是"程序启动后一直不扫，等五分钟才动"。
         这两类行必须排除：端口占用、以及限流相关的说明性文案（不是实际命中）。 */
      if(/已被占用|同时开两个监控|请关掉另一个监控窗口/.test(l)) continue;
      const m=l.match(/^\[(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})\]/);
      if(m){ const t=new Date(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+m[6]).getTime(); if(t>lastPunishAt) lastPunishAt=t; }
    }
    if(!lastPunishAt) return;
    const ageMin=(Date.now()-lastPunishAt)/60000;
    /* 刚被限流（10 分钟内）→ 静默 5 分钟；已经静了一会儿 → 只静默 60 秒就可以试探一次 */
    const quietSec=ageMin<10?300:60;
    throttle.level=1; throttle.until=Date.now()+quietSec*1000;
    throttle.reason="上次运行末尾仍被限流（RGV587）"; throttle.at=new Date().toISOString();
    log("启动自检：上次限流发生在 "+ageMin.toFixed(0)+" 分钟前 → 先静默 "+quietSec+" 秒再试探（连打会把冷却窗口一直续上）。");
  }catch(e){}
}

/* pageLooksChallenged 已纯搬家至 src/browser.cjs */

(async()=>{
  fs.mkdirSync(DATA,{recursive:true});
  log("=== 闲鱼扫货监控启动 ===");
  filterTreeLoad();
  try{ const _n=Object.keys(bstate.filterTreeCache).length; if(_n) log("筛选项缓存：已载入 "+_n+" 个关键词的官方筛选项"); }catch(e){}
  cleanStaleOnStart();
  seedThrottleFromLog();
  log("任务数: "+(cfg.tasks||[]).length+" | 间隔: "+cfg.intervalSeconds+"s(±"+cfg.jitterSeconds+"s)");
  if(!(cfg.tasks||[]).length){
    log("⚠ 当前没有配置任何搜索任务，程序不会抓取任何商品。请在面板「搜索设置 → ① 扫什么」里添加一个任务（搜索关键词/地区/价格）。");
  }
  /* 远程停用公告：启动时立刻查一次（fire-and-forget，内部自带 try/catch，绝不影响启动主链） */
  checkRemoteStatus(true);
  /* 先把界面端口抢下来，抢不到说明已经有实例在跑 —— 这时连浏览器都不碰，
     避免把自己刚拉起的 chromium 和共享的 data\browser-profile 配置锁搞坏。 */
  if(!(await startProxy())){
    log("本实例不启动浏览器：已有监控在运行，1.5 秒后退出。");
    return;
  }
  try{ await ensurePage(); }catch(e){ log("预热失败(稍后重试): "+e.message); }
  /* 【启动待命 2026-11-04】默认不立刻开扫：浏览器和登录态已经准备好了，但一个搜索请求都不发。
     想恢复老行为（启动即扫）把 config.json 里 startMode 改成 "auto"。 */
  if(cfg.startMode==="auto"){
    holdOn=false; holdSince=0; holdResumedAt=Date.now(); holdSave();
    log("   启动模式：自动开始（startMode=auto）");
  }else{
    holdSet(true,"boot");
    log("   启动模式：待命（startMode=hold）—— 已还原登录态，但本轮不会发任何搜索请求。");
    log("   点面板右上角「▶ 开始监控」，或托盘菜单「开始监控」开始扫。");
  }
  /* ---- 深度探针：node monitor.cjs --probe-depth ----
     回答"深翻页到底能不能超过 25 页、闲鱼给的上限在哪"。
     必须走 callSearch 本身，因为请求要靠页面拦下来的 baxia 风控令牌重签，
     自己拼签名一律 FAIL_SYS_ILLEGAL_ACCESS（已验证）。
     只读：不写 hits/seen/deep-state，只打日志 + 落 data\probe-depth.json。 */
  if(process.argv.indexOf("--probe-depth")>=0){
    const t0=(cfg.tasks||[]).find(t=>t.enabled!==false)||(cfg.tasks||[])[0]||{keyword:""};
    const PAGES=[1,2,3,5,10,20,24,25,26,27,28,30,35,40,45,50];
    const out=[];
    log("=== 深度探针开始：关键词「"+t0.keyword+"」，抽查 "+PAGES.length+" 个页码 ===");
    for(let i=0;i<PAGES.length;i++){
      const pg=PAGES[i];
      if(i) await nap(2500);
      let rows=-1,declared=null,hasNext=null,err="";
      try{
        const list=await callSearch(t0,pg);
        rows=list.length;
        declared=(bstate.pageMeta&&bstate.pageMeta.declared!=null)?bstate.pageMeta.declared:null;
        hasNext=(bstate.pageMeta&&bstate.pageMeta.hasNextPage!=null)?bstate.pageMeta.hasNextPage:null;
      }catch(e){ err=String(e&&e.message).slice(0,90); }
      out.push({pg:pg,rows:rows,declared:declared,hasNext:hasNext,err:err});
      log("  第"+String(pg).padStart(2)+"页: 拿到 "+String(rows).padStart(3)+" 条 | 服务端自报 "+declared+" | 还有下页="+hasNext+(err?(" | 错误="+err):""));
    }
    try{ writeJSON(path.join(DATA,"probe-depth.json"),{at:new Date().toISOString(),task:t0.name,keyword:t0.keyword,pages:out}); }catch(e){}
    const got=out.filter(x=>x.rows>0).length;
    const empty=out.filter(x=>x.rows===0).map(x=>x.pg);
    log("=== 探针结论：有数据的页 "+got+"/"+out.length+"；空页 "+JSON.stringify(empty)+" ===");
    log("=== 若 26 页以后仍有 30 条，说明 deepMaxPages 可提到 50 走满 1500 条硬上限 ===");
    await closeBrowserQuiet();
    process.exit(0);
  }
  let round=0;  while(!stop){
    /* 【远程停用公告 2026-11-05】每隔几小时检查一次开发者状态文件（内部自带时间节流，
       不会每轮都请求）。放最前面：即使处于待命/停用，也能检测到开发者已恢复为 ok。 */
    try{ await checkRemoteStatus(false); }catch(e){}
    /* 【启动待命 2026-11-04】待命期间绝不动网：不发搜索、不探卖家主页、不推手机。
       每秒醒一次检查状态，所以点「开始监控」会【立刻】开始，不用等 nap 走完。 */
    if(holdOn){
      if(nextScanAt!==null) nextScanAt=null;
      await nap(1000);
      continue;
    }
    /* 【连点保护 2026-11-04】刚扫过就被点「开始监控」时，在这里先等够间隔再开跑，
       期间不发任何搜索请求。若中途又被点「暂停」，循环立刻退出（holdOn 变 true）。 */
    if(resumeNotBefore){
      const __l0=resumeNotBefore-Date.now();
      if(__l0>0){
        log("⏳ 连点保护：刚扫过，顺延 "+Math.ceil(__l0/1000)+" 秒再开始本轮（这段时间不会发出任何搜索请求）");
        while(!stop&&!holdOn&&(resumeNotBefore-Date.now())>0){
          nextScanAt=new Date(resumeNotBefore).toISOString();
          await nap(Math.min(1000,Math.max(50,resumeNotBefore-Date.now())));
        }
      }
      resumeNotBefore=0;
      nextScanAt=null;
      if(holdOn) continue;   /* 顺延等待期间又被点「暂停」→ 回顶部继续待命，这一轮不开跑 */
    }
    round++;
    roundNo=round;
    /* 每 60 轮（约 4 小时）顺手看一眼 Code Cache 是否又涨过阈值 */
    if(round%60===0){ try{ sweepCodeCache("第 "+round+" 轮"); }catch(e){} }
    /* 同时收一次 data 里的过期归档快照和 .bak（只删 7 天前的、只留最新 1 份归档） */
    if(round%60===0){ try{ sweepDataJunk("第 "+round+" 轮"); }catch(e){} }
    /* 人工验证等待：页面正弹着验证时，绝不导航/刷新/点击 —— 否则用户永远验证不过去。
       改进（v2026-10-19）：
       ① 每轮检查间隔仍为 60s，但单次等待最少给足 120s（用户点滑块需要时间，旧版几秒就跳走）
       ② 验证通过后【延迟 60s 再发请求】：刚过验证立刻扫等于立刻又触发风控
       ③ 全程不退出进程 —— 旧版这里会 continue 到轮末，若 meanwhile 抛错就整个没了 */
    if(bstate.manualVerify){
      /* 【修 Bug 2026-12-21】用户手动关掉弹出的验证窗口（page.isClosed()）绝对不等于「验证通过」。
         以前 pageLooksChallenged() 在窗口关闭时返回 false → 误判验证通过、把限流冷却清零、60 秒后
         再次强弹可见窗口撞墙死循环。现在：检测到窗口已关 → 立刻切回无窗口后台模式，老实走完冷却。 */
      if(!bstate.page||bstate.page.isClosed()){
        bstate.manualVerify=false;
        bstate.manualVerifySawChallenge=false;
        if(bstate.VISIBLE_OVERRIDE){
          bstate.VISIBLE_OVERRIDE=false;
          bstate.visibleCoolRounds=0;
        }
        await closeBrowserQuiet();
        const leftCool=Math.max(300000,(throttle.until||0)-Date.now());
        throttle.until=Date.now()+Math.min(1200000,leftCool);
        log("验证窗口已被关闭 → 切回无窗口后台模式，静默冷却 "+Math.round((throttle.until-Date.now())/1000)+"s 后再试（不再反复弹窗）。");
        if(stop) break;
        continue;
      }
      /* 如果弹出窗口里其实是「登录框」（会话过期），直接自动暂停提醒扫码，不再死等滑块 */
      if(await pageLooksLoggedOut()){
        bstate.manualVerify=false;
        bstate.manualVerifySawChallenge=false;
        freshInfo.loginLevel="bad";
        freshInfo.loginBad=true;
        freshInfo.loginWhy="闲鱼会话已过期（页面弹出登录框，需要重新扫码）";
        if(bstate.VISIBLE_OVERRIDE){
          bstate.VISIBLE_OVERRIDE=false;
          bstate.visibleCoolRounds=0;
        }
        await closeBrowserQuiet();
        log("⚠ 检测到验证窗口里弹出的是登录框（会话已过期）→ 已收回窗口并自动暂停，请在面板点【登录 / 换号】重新扫码。");
        holdSet(true,"登录态过期，请重新扫码");
        if(stop) break;
        continue;
      }
      const challengedNow=await pageLooksChallenged();
      if(challengedNow) bstate.manualVerifySawChallenge=true;
      /* 至少让用户有 120s 的操作窗口，再判断验证是否通过 */
      const elapsed=Date.now()-(bstate.manualVerifyAt||Date.now());
      if(elapsed<120000&&challengedNow){
        const left=Math.ceil((120000-elapsed)/1000);
        log("人工验证等待中：请在浏览器窗口完成验证（还需等待最多 "+left+"s 后自动检测）…");
        nextScanAt=new Date(Date.now()+30000).toISOString();
        await nap(30000);
        if(stop) break;
        continue;
      }
      if(!challengedNow){
        const sawChallenge=!!bstate.manualVerifySawChallenge;
        bstate.manualVerify=false;
        bstate.manualVerifySawChallenge=false;
        if(sawChallenge){
          /* 【2026-12-16 保住刚过滑块的同一浏览器会话】
             以前这里立刻 closeBrowserQuiet() 切回 --headless=new，导致刚在可见窗里通过滑块的
             baxia 内存态与指纹瞬间作废，60 秒后无窗口第 1 轮立刻再次 FAIL_SYS_USER_VALIDATE。
             现在保留这个已通过验证的可见窗口先稳跑 2 轮，确认不限流后再自动收回成无窗口。 */
          try{ await saveCookies(); }catch(e){}
          if(bstate.VISIBLE_OVERRIDE) bstate.visibleCoolRounds=2;
          log("验证页已消失 → 验证通过（保留当前已验证浏览器先稳跑 2 轮，再自动收回无窗口）；静默 60s 后恢复扫描。");
          throttle.until=Date.now()+60000;
          throttle.level=0;
          throttle.reason="验证刚通过，冷却 60s";
          nextScanAt=new Date(Date.now()+60000).toISOString();
          await nap(60000);
        }else{
          if(bstate.VISIBLE_OVERRIDE){
            bstate.VISIBLE_OVERRIDE=false;
            bstate.visibleCoolRounds=0;
            try{ await saveCookies(); }catch(e){}
            await closeBrowserQuiet();
            log("         已收回可见窗口，恢复无窗口模式（下一轮自动重开）。");
          }
          log("可见窗口未弹出滑块（属纯频率限流，非人工验证），继续走完整冷却期。");
        }
        if(stop) break;
        continue;
      }else{
        const mins=Math.max(1,Math.round((Date.now()-bstate.manualVerifyAt)/60000));
        log("人工验证仍未完成（已 "+mins+" 分钟）：本轮不扫描、不刷新页面 —— 请在浏览器窗口里完成验证。");
        nextScanAt=new Date(Date.now()+60000).toISOString();
        await nap(60000);
        if(stop) break;
        continue;
      }
    }
    /* 冷却期没到就先等，别去试探：限流是滑动窗口，冷却期内每试探一次都会把窗口往后推 */
    const preCool=(throttle.until||0)-Date.now();
    if(preCool>0){
      log("限流冷却中：第 "+round+" 轮先静默 "+(preCool/1000).toFixed(0)+"s（第 "+throttle.level+" 级退避）");
      nextScanAt=new Date(Date.now()+preCool).toISOString();
      const __pc=await napBreakable(preCool);
      if(__pc==="stop") break;
      if(__pc==="hold") continue;
    }
    log("--- 第 "+round+" 轮（"+(process.env.SCAN_MODE_TAG||((cfg.noWindow!==false&&bstate.VISIBLE_OVERRIDE===false)?"无窗口":"有头"))+"）---");
    /* 把本轮结果记下来给「体检」用：成功/异常都要留痕，否则面板只能显示"最后一轮很久以前"，
       分不清是"卡住了"还是"每轮都报错"。 */
    lastRoundAt=Date.now();
    let lastRoundPages=0;
    try{
      const r=await scanOnce();
      lastRoundErr="";
      lastRoundFresh=(r&&Number(r.fresh))||0;
      lastRoundSeeded=(r&&Number(r.seeded))||0;
      lastRoundPages=(r&&Number(r.pagesFetched))||0;
    }catch(e){
      lastRoundErr=String((e&&e.message)||e).slice(0,300);
      log("本轮异常: "+e.message);
    }
    lastRoundDoneAt=Date.now();
    /* 【2026-11-05 自动重建会话】一轮扫完之后判一次"是不是只拿到旧数据"。
       触发条件全部满足才动手：
         · 有新数据口径（newestAgoMinutes）可用，且 >= 5 小时
         · 没在限流退避里（throttle.level 0 且冷却已过）——风控期重建只会更糟
         · 登录态没掉（loginBad 为假）——掉了是另一条路径，该重登不是重建
         · 没被判少返（throttled 为假）
         · 本次运行重建次数没到上限
       任意一条不满足就只累计/清零，不动浏览器。 */
    if(!stop&&!bstate.manualVerify){
      /* 注意：newestAgoMinutes 可能是 null（本轮所有任务都失败/没拿到数据）。
         Number(null)=0 是有限数，会被下面的 isFinite 判成"新鲜"，从而把陈旧计数误清零。
         所以先判空再转数字，拿不到就当作"无结论"，既不累计也不清零。 */
      const __agoRaw=freshInfo.newestAgoMinutes;
      const __ago=(__agoRaw==null||__agoRaw==="")?NaN:Number(__agoRaw);
      const __coolLeft=Math.max(0,(throttle.until||0)-Date.now());
      const __canRebuild=(__coolLeft<=0&&Number(throttle.level||0)===0
        &&freshInfo.loginBad!==true&&!freshInfo.throttled
        &&bstate.sessionRebuilds<SESSION_REBUILD_MAX);
      if(isFinite(__ago)&&__ago>=STALE_MIN_AGO){
        bstate.staleRounds++;
        log("   数据陈旧判定：连续 "+bstate.staleRounds+"/"+STALE_ROUNDS_TO_REBUILD+" 轮（接口最新 "+__ago+" 分钟前）"
          +(__canRebuild?"":" · 本轮不重建（限流中或登录态异常或已达上限）"));
        if(bstate.staleRounds>=STALE_ROUNDS_TO_REBUILD&&__canRebuild){
          try{ await hardRebuildSession(__ago+" 分钟前"); }catch(e){ log("   → 重建会话异常: "+String(e&&e.message||e).slice(0,80)); }
        }
      }else if(isFinite(__ago)&&bstate.staleRounds>0){
        log("   ✔ 数据已恢复新鲜（接口最新 "+__ago+" 分钟前），陈旧计数归零");
        bstate.staleRounds=0;
      }
    }
    /* 扫完之后补查卖家主页（第三路商贩信号）。
       放在这里而不是 scanOnce 里面，是因为它要单独占 page、不能被扫描的等待打断；
       而且它自带限速和连败退避，出问题也只会跳过，不影响主流程。
       限流冷却期内不查 —— 那会儿本来就跟风控贴着，别再去加码。
       【2026-12-15 削峰】空窗补抓或基线轮已连续翻了 >=3 页时，跳过本轮卖家主页探查，
       避免「5 页搜索 + 5 次主页 = 单轮 10 连发」把风控分顶爆；常规 1~2 页轮照常查。 */
    if(!stop&&!bstate.manualVerify&&!((throttle.until||0)>Date.now())){
      if(lastRoundPages>=3){
        log("   [主页信号] 本轮已翻 "+lastRoundPages+" 页（补抓/基线），跳过本轮卖家主页探查以防单轮请求过密");
      }else{
        try{ await probeSellerProfilesRound(); }catch(e){ log("   [主页信号] 跳过: "+String(e&&e.message).slice(0,80)); }
      }
    }
    /* 本轮刚进入人工验证等待时，直接回到循环顶部由 manualVerify 分支守候（不要在这里先死等 15 分钟） */
    if(bstate.manualVerify) continue;
    /* 过滑块后保留的可见窗口：稳跑满 visibleCoolRounds 个正常轮次后自动收回为无窗口模式 */
    if(bstate.VISIBLE_OVERRIDE&&!lastRoundErr&&Number(throttle.level||0)===0&&!((throttle.until||0)>Date.now())){
      if(bstate.visibleCoolRounds>0) bstate.visibleCoolRounds--;
      if(bstate.visibleCoolRounds<=0){
        bstate.VISIBLE_OVERRIDE=false;
        try{ await saveCookies(); }catch(e){}
        await closeBrowserQuiet();
        log("   ✔ 已连续稳跑恢复，自动收回可见窗口切回无窗口模式。");
      }
    }
    const eff=effectiveInterval(cfg, new Date());
    const base=eff.intervalSeconds*1000;
    const jit=Math.round(((cfg.jitterSeconds||30)*1000)*(Math.random()*2-1));
    let wait=Math.max(15000,base+jit);
    /* 被限流时退避：这一轮剩下的时间不扫，等风控冷却 */
    const cool=(throttle.until||0)-Date.now();
    if(cool>0){
      wait=Math.max(wait,cool);
      log("限流冷却中：本轮改为等待 "+(wait/1000).toFixed(0)+"s（第 "+throttle.level+" 级退避）");
    }
    nextScanAt=new Date(Date.now()+wait).toISOString();
    if(eff.inNight) log("🌙 夜间降频中（"+String(eff.startHour).padStart(2,"0")+":00–"+String(eff.endHour).padStart(2,"0")+":00）：等待 "+(wait/1000).toFixed(0)+"s 后下一轮");
    else log("等待 "+(wait/1000).toFixed(0)+"s 后下一轮");
    const __wait=await napBreakable(wait);
    if(__wait==="stop") break;
    if(__wait==="hold") continue;   /* 等待期间点了暂停 → 回顶部进待命，立刻生效 */
  }
})().catch(e=>{ log("FATAL "+(e&&e.message)); process.exit(1); });
/* ===== 快速关闭（修复关窗口卡顿） ===== */
/* ===== 浏览器进程清理（全部非阻塞，避免关闭卡顿） ===== */
/* 注：spawnAsync / execSync 已提前到文件第 1 行声明，避免启动 IIFE 调 cleanStaleOnStart() 时踩 TDZ。 */

/* hasStaleBrowsers / killByProfileAsync 已纯搬家至 src/browser.cjs */

/* sweepCodeCache / sweepDataJunk 已纯搬家至 src/storage.cjs（文件顶部已解构引入，无 TDZ 风险） */

function cleanStaleOnStart(){
  try{
    /* 启动先扫一次缓存（此时浏览器还没起来，文件句柄全是空闲的，删得最干净） */
    try{ sweepCodeCache("启动"); }catch(e){}
    try{ sweepDataJunk("启动"); }catch(e){}
    if(!hasStaleBrowsers()) return;
    log("检测到上次残留的浏览器进程，正在清理...");
    killByProfileAsync();
  }catch(e){}
}

/* 退出：先等浏览器干净关闭（实测约 60ms），再兜底清理，然后退出 */
let shuttingDown=false;
async function shutdown(code,reason){
  if(shuttingDown) return; shuttingDown=true; stop=true;
  /* 只在"用户主动停"时才写退出标记；崩溃走的是 process 级异常，根本到不了这里，
     所以 guard.cjs 看不到标记 = 意外死亡 = 该推告警。 */
  try{ if(reason) writeExitMark(reason); }catch(e){}
  /* 退出前立刻刷盘：把防抖中的 hits.json 和脏的价格记忆落盘，防止最后几秒的操作/数据丢失 */
  flushPendingWrites();
  loginSessClose();
  try{
    closeBrowserFireAndForget();
  }catch(e){}
  /* 不 await ctx.close()：Chromium 8~11 个子进程时 close 会阻塞 1~3 秒，
     端口迟迟不放，托盘「退出程序」干等。改成 fire-and-forget，
     配合 killByProfileAsync（独立 PowerShell 兜底收 Chromium）立刻放端口。 */
  killByProfileAsync();
  process.exit(code||0);
}
/* 控制台关闭时收尾：仅在真控制台(TTY)下启用 */
try{
  if(process.stdin.isTTY){
    process.stdin.on("end",function(){ shutdown(0,"window"); });
    process.stdin.on("close",function(){ shutdown(0,"window"); });
    process.stdin.resume();
  }
}catch(e){}

/* ===== 【全局异常兜底 2026-11-03】 =====
   为什么加：本文件此前 **一个 process.on 都没有**（guard.cjs 四个都有）。
   Node 24 遇到没人接的 Promise 异常，默认行为是【直接杀进程且不写日志】——
   表现就是监控突然没了，monitor.log 里最后一行还是上一轮的「等待 N s 后下一轮」，
   什么线索都没有，只能看 guard.log 才知道「哦，它死了」。
   分两类对待：
     · unhandledRejection：单个异步调用漏了 await 之类，进程状态本身没问题
       → 只记日志 + 推一条告警，【不退出】，下一轮照常扫。这是最常见的。
     · uncaughtException：同步代码抛到顶层，状态可能已经脏了
       → 记日志后走 shutdown(1,"crash")，让 guard 干净地拉一个新的。
   注意 reason 不能传 "stop"/"window"/"parent"/"relogin" ——
   那几个在 guard.cjs 的「用户主动停」白名单里，传了就不会告警、也不拉起来。 */
let __rejCount=0;
process.on("unhandledRejection",function(reason){
  __rejCount++;
  const msg=String((reason&&(reason.stack||reason.message))||reason).slice(0,500);
  try{ log("⚠ 未捕获的异步异常（第 "+__rejCount+" 次，已忽略并继续运行）: "+msg); }catch(e){}
  /* 只在前 3 次推手机，避免某个每轮都失败的点把人吵死 */
  if(__rejCount<=3){
    try{ sendAlert("程序内部出现未捕获异常但仍在运行",
      "这是第 "+__rejCount+" 次。监控没有退出，扫描会继续。\n\n"+msg.slice(0,300)+"\n\n如果反复出现，把这行日志发给开发者。"); }catch(e){}
  }
});
process.on("uncaughtException",function(err){
  const msg=String((err&&(err.stack||err.message))||err).slice(0,500);
  try{ log("✖ 未捕获的同步异常，准备重启: "+msg); }catch(e){}
  try{ sendAlert("程序崩溃，正在自动重启", String((err&&err.message)||err).slice(0,300)); }catch(e){}
  /* 给日志和告警 1.5 秒落地时间，再走正常收尾流程（不写退出标记 → guard 会拉起来） */
  setTimeout(function(){ try{ shutdown(1,"crash"); }catch(e){ process.exit(1); } },1500);
});
process.on("SIGINT",function(){ try{ log("收到 SIGINT（Ctrl+C），准备退出"); }catch(e){} shutdown(0,"signal"); });
process.on("SIGTERM",function(){ try{ log("收到 SIGTERM（被要求结束进程），准备退出"); }catch(e){} shutdown(0,"signal"); });
/* ===== 父进程守护（解决关窗口卡顿的关键） =====
   Windows 关闭控制台窗口时，node 常常收不到信号，
   导致上层 cmd/powershell 一直等它（最长 5 秒宽限期）——这就是"卡"。
   这里每 400ms 检查父进程是否还在，一旦消失立刻收尾。
   ※ 后台/无人值守启动（比如从别的程序里拉起来）时，把环境变量 SCAN_KEEP_ALIVE 设为 1，
     就跳过这个守护 —— 否则上层短暂的 shell 一退出，监控会跟着退出。 */
try{
  /* 【修 BUG-O：父进程守护过于激进】
     ① process.ppid 在模块顶层求值。若监控是被计划任务 / 服务管理器 / 某个启动器拉起来的，
        而那个父进程自己很快就退出了，这里 250ms 内就判定"上层窗口已关闭"→ shutdown(0)，
        程序启动即退，用户完全看不出原因（日志里只有一句"上层窗口已关闭，正在退出..."）。
     ② 旧逻辑只要 process.kill 抛异常就算死。权限不足（EPERM）也会抛 —— 那并不代表父进程没了。
     修法：延迟 5 秒再开始守护（给父进程链留出退出/交接时间），并且只认 ESRCH（真正不存在）。 */
  /* 【修 BUG-P：被启动器拉起时必自杀】——这是"点了【立即重新登录】之后程序再也起不来"的真正原因。
     `3-重新登录并恢复.cmd` 末尾曾经是 `start "" cmd /c "1-启动监控.cmd"`（该脚本已废弃，现在直接起 monitor），
     那个 cmd 只是个一次性中转，它跑完就退；而它自己没有设 SCAN_KEEP_ALIVE，
     于是新起的 monitor 的 process.ppid 正是这个短命 cmd → 5 秒后 ESRCH → 自己退出。
     表现为：登录窗口关掉、监控窗口一闪就没、面板打不开，用户只看到"启动不了 / 没登录"。

     判定改成看"我是不是在真控制台里被前台运行"：
       · process.stdin.isTTY === true  → 用户双击 .cmd 得到的前台黑窗口，守护有意义（关窗口要收尾）
       · 否则（start / Start-Process / spawn / 计划任务 / .vbs / 任何 launcher）
         → 父进程只是中转，跟本进程的存活无关，一律不守护
     环境变量 SCAN_KEEP_ALIVE 现在只用于"TTY 下也强制不守护"（双向都成立）。 */
  const PARENT_PID=process.ppid;
  const interactiveConsole=(function(){ try{ return !!process.stdin.isTTY; }catch(e){ return false; } })();
  if(process.env.SCAN_KEEP_ALIVE==="1"){
    log("后台模式：已跳过父进程守护（SCAN_KEEP_ALIVE=1），关闭上层窗口不会影响监控。");
  }else if(!interactiveConsole){
    log("已跳过父进程守护（非前台控制台启动，父进程只是启动器，它的退出与本进程无关）。");
  }else if(PARENT_PID&&PARENT_PID>0){
    let guard=null;
    const arm=setTimeout(function(){
      guard=setInterval(function(){
        let dead=false;
        try{ process.kill(PARENT_PID,0); }
        catch(e){ if(e&&e.code==="ESRCH") dead=true; }   /* 只有"进程不存在"才算退出 */
        if(dead){
          clearInterval(guard);
          log("上层窗口已关闭，正在退出...");
          shutdown(0,"parent");
        }
      },250);
      if(guard.unref) guard.unref();
    },5000);
    if(arm.unref) arm.unref();
  }
}catch(e){}
