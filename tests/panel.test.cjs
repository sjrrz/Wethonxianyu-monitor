"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const PANEL_DIR = path.join(ROOT, "panel");
const MODULE_SCRIPTS = [
  "utils.js",
  "seller.js",
  "notify-ui.js",
  "settings.js",
  "list.js"
];

function createBrowserSandbox() {
  const store = new Map();
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    JSON,
    Error,
    parseInt,
    parseFloat,
    isFinite,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(String(k), String(v)); },
      removeItem: (k) => { store.delete(String(k)); }
    },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {}
    },
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) })
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  return sandbox;
}

function loadPanelScripts(sandbox, files) {
  const ctx = vm.createContext(sandbox);
  for (const f of files) {
    const src = fs.readFileSync(path.join(PANEL_DIR, f), "utf8");
    vm.runInContext(src, ctx, { filename: "panel/" + f });
  }
  return ctx;
}

test.describe("panel/index.html 与 style.css 资源完整性", () => {
  test("index.html 正确按顺序引用 style.css、5 个子模块与 inject.js", () => {
    const html = fs.readFileSync(path.join(PANEL_DIR, "index.html"), "utf8");
    const css = fs.readFileSync(path.join(PANEL_DIR, "style.css"), "utf8");
    assert.ok(css.length > 10000, "style.css 应包含完整面板样式");
    assert.ok(css.includes("#__scan_panel"), "style.css 应包含 #__scan_panel 根样式");
    assert.ok(html.includes('href="/__scan/style.css"'), "index.html 应引入 /__scan/style.css");

    let lastIdx = -1;
    for (const f of MODULE_SCRIPTS) {
      const needle = 'src="/__scan/panel/' + f + '"';
      const idx = html.indexOf(needle);
      assert.ok(idx > lastIdx, "index.html 应按顺序引入 " + needle);
      lastIdx = idx;
    }
    const injIdx = html.indexOf('src="/__scan/inject.js"');
    assert.ok(injIdx > lastIdx, "inject.js 必须在所有子模块之后引入");
  });
});

test.describe("panel/utils.js · 纯工具函数", () => {
  const sb = createBrowserSandbox();
  loadPanelScripts(sb, ["utils.js"]);
  const U = sb.__SCAN_PANEL.utils;

  test("esc 与 safeHttpUrl 完整转义 HTML 并阻断非 http/https 协议", () => {
    assert.equal(U.esc('<img src=x onerror="alert(1)">\'&'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;');
    assert.equal(U.esc(null), "");
    assert.equal(U.esc(undefined), "");
    assert.equal(U.safeHttpUrl("https://www.goofish.com/item?id=1"), "https://www.goofish.com/item?id=1");
    assert.equal(U.safeHttpUrl("http://example.com/a"), "http://example.com/a");
    assert.equal(U.safeHttpUrl("javascript:alert(1)"), "#");
    assert.equal(U.safeHttpUrl("data:text/html,hi"), "#");
    assert.equal(U.safeHttpUrl(""), "#");
  });

  test("parsePublishAt 与 publishMsOf 兼容补零/不补零/ISO 时区并拒绝越界日期", () => {
    assert.ok(isFinite(U.parsePublishAt("2026/12/5 0:15:29")));
    assert.ok(isFinite(U.parsePublishAt("2026-12-05T00:15:29+08:00")));
    assert.ok(Number.isNaN(U.parsePublishAt("2026-02-30 10:00:00")));
    assert.equal(U.publishMsOf({ publishTime: 1700000000000 }), 1700000000000);
    assert.equal(U.publishMsOf(null), 0);
  });

  test("cdText / fmtDur / minsText / twLabelOf 文案格式准确", () => {
    assert.equal(U.cdText(null), "待定");
    assert.equal(U.cdText(0), "正在刷新…");
    assert.equal(U.cdText(125), "02:05");
    assert.equal(U.fmtDur(45000), "45 秒");
    assert.equal(U.fmtDur(185000), "3 分 5 秒");
    assert.equal(U.minsText(0), "刚刚");
    assert.equal(U.minsText(45), "45 分钟前");
    assert.equal(U.minsText(120), "2 小时前");
    assert.equal(U.twLabelOf(0), "全部");
    assert.equal(U.twLabelOf(24), "24小时");
  });

  test("createRegionHelpers 正确生成省/市/区县下拉选项", () => {
    const fakeCatalog = {
      regionGroups: [
        { list: [{ p: "广西", c: [{ n: "桂林", a: ["秀峰区", "阳朔县"] }] }] }
      ]
    };
    const reg = U.createRegionHelpers(() => fakeCatalog);
    assert.equal(reg.citiesOf("广西").length, 1);
    assert.deepEqual(reg.areasOf("广西", "桂林"), ["秀峰区", "阳朔县"]);
    const cHtml = reg.cityOpts("广西", "桂林");
    assert.ok(cHtml.includes('value="桂林" selected'));
    const aHtml = reg.areaOpts("广西", "桂林", "阳朔县");
    assert.ok(aHtml.includes('value="阳朔县" selected'));
  });
});

test.describe("panel/*.js · 全部子模块装配与模板渲染冒烟", () => {
  test("5 个子模块正常注册、装配，核心模板函数无异常渲染", () => {
    const sb = createBrowserSandbox();
    loadPanelScripts(sb, MODULE_SCRIPTS);
    const ns = sb.__SCAN_PANEL;
    assert.ok(ns && ns.utils && ns.createSeller && ns.createNotifyUI && ns.createSettings && ns.createList);

    const state = {
      catalog: {
        regionGroups: [{ name: "华南", list: [{ p: "广西", c: [{ n: "桂林", a: ["秀峰区"] }] }] }],
        hotCities: [{ label: "桂林", province: "广西", city: "桂林" }],
        sorts: [{ key: "default", label: "综合" }],
        priceSorts: [{ key: "", label: "不限" }],
        publishDays: [{ v: 0, label: "最新" }],
        credits: [{ v: "", label: "不限" }],
        categories: [{ v: "phone", label: "手机数码" }],
        quickFilters: [{ key: "filterPersonal", label: "个人闲置" }],
        brands: [{ v: "apple", label: "Apple/苹果" }],
        storages: [{ v: 256, label: "256G" }],
        versions: [{ v: "cn", label: "国行" }]
      },
      conf: {
        tasks: [],
        notify: { enabled: true, channels: { bark: { enabled: true, filled: true } } }
      },
      tab: "list",
      scopeMode: "all",
      timeWin: 24,
      sbManageOpen: false
    };
    const U = ns.utils;
    const reg = U.createRegionHelpers(() => state.catalog);

    const sellerMod = ns.createSeller({
      state, esc: U.esc, spTime: U.spTime, toast: U.toast, loadHits: () => {}
    });
    const notifyMod = ns.createNotifyUI({ state, esc: U.esc });
    const settingsMod = ns.createSettings({
      state, esc: U.esc, grpWrap: U.grpWrap, toast: U.toast,
      citiesOf: reg.citiesOf, areasOf: reg.areasOf, cityOpts: reg.cityOpts, areaOpts: reg.areaOpts,
      notifyCard: notifyMod.notifyCard, readNotifyForm: notifyMod.readNotifyForm, bindNotifyUI: notifyMod.bindNotifyUI,
      switchTab: () => {}, loadHits: () => {}
    });
    const listMod = ns.createList({
      state, PANEL_ID: "__scan_panel", TW_KEY: "__scan_timewin", TW_OPTS: [1, 3, 6, 12, 24, 0],
      clockState: { last: null, next: null, rate: 0, hold: false, holdMin: 0 },
      esc: U.esc, fmt: U.fmt, agoText: U.agoText, parsePublishAt: U.parsePublishAt, publishMsOf: U.publishMsOf,
      minsText: U.minsText, hmsText: U.hmsText, twLabelOf: U.twLabelOf, readAtOf: U.readAtOf, toast: U.toast,
      startClock: () => {}, updateLoginBar: () => {}, updateLoginBadge: () => {}, openFilter: settingsMod.openFilter,
      SB_OPEN_KEY: sellerMod.SB_OPEN_KEY, SB_SEEN_KEY: sellerMod.SB_SEEN_KEY,
      sbLSGet: sellerMod.sbLSGet, sbLSSet: sellerMod.sbLSSet,
      wireSellerBar: sellerMod.wireSellerBar, wireLookBtns: sellerMod.wireLookBtns
    });

    const nHtml = notifyMod.notifyCard();
    assert.ok(nHtml.includes("__scan_nt_on"), "notifyCard 应输出推送开关控件");

    const tHtml = settingsMod.taskForm(settingsMod.newTask(), 0);
    assert.ok(tHtml.includes('data-f="keyword"'), "taskForm 应输出关键词输入框");

    const bwHtml = settingsMod.bwEditor("excludeWords", "标题屏蔽词", ["模型机"], "测试");
    assert.ok(bwHtml.includes("模型机"), "bwEditor 应渲染已有屏蔽词标签");

    assert.equal(listMod.scopeLabel([1, 2, 3], [1], [2, 3]), "显示全部 (3)");
    state.scopeMode = "unread";
    assert.equal(listMod.scopeLabel([1, 2, 3], [1], [2, 3]), "没看过的 (1)");
  });
});
