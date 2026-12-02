'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const monitorSrc = fs.readFileSync(path.join(ROOT, 'monitor.cjs'), 'utf8');

function extractFn(src, name) {
  const idx = src.indexOf('function ' + name + '(');
  assert.ok(idx >= 0, '找不到函数: ' + name);
  let depth = 0;
  const start = src.indexOf('{', idx);
  let i = start;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  return src.slice(idx, i + 1);
}

describe('核心文件语法检查', () => {
  for (const rel of ['monitor.cjs', 'notify.cjs', 'price-memory.cjs', 'guard.cjs', 'login-manual.cjs', 'publish-announce.cjs', 'src/storage.cjs', 'panel/inject.js']) {
    it(rel + ' 语法无误', () => {
      execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
    });
  }
});

describe('monitor.cjs · 安全护栏与并发排队锁', () => {
  it('localReqAllowed 放行本机面板与托盘，拦截跨站与 DNS Rebinding', () => {
    const localReqAllowed = new Function('return ' + extractFn(monitorSrc, 'localReqAllowed'))();
    assert.equal(localReqAllowed({ url: '/__scan/config', method: 'POST', headers: { host: '127.0.0.1:59288', origin: 'http://127.0.0.1:59288', 'sec-fetch-site': 'same-origin' } }, 59288), '');
    assert.equal(localReqAllowed({ url: '/__scan/stop', method: 'POST', headers: { host: '127.0.0.1:59288' } }, 59288), '');
    assert.equal(localReqAllowed({ url: '/', method: 'GET', headers: { host: 'localhost:59288', 'sec-fetch-site': 'cross-site' } }, 59288), '');
    assert.notEqual(localReqAllowed({ url: '/__scan/hits.json', method: 'GET', headers: { host: 'evil.com:59288' } }, 59288), '');
    assert.notEqual(localReqAllowed({ url: '/__scan/config', method: 'POST', headers: { host: '127.0.0.1:59288', origin: 'https://evil.com' } }, 59288), '');
    assert.notEqual(localReqAllowed({ url: '/__scan/config', method: 'POST', headers: { host: '127.0.0.1:59288', origin: 'null' } }, 59288), '');
    assert.notEqual(localReqAllowed({ url: '/__scan/relogin', method: 'GET', headers: { host: '127.0.0.1:59288', 'sec-fetch-site': 'cross-site' } }, 59288), '');
  });

  it('withPageLock 保证多任务严格串行且单个异常不锁死队列', async () => {
    const withPageLock = new Function(`
      let __pageLockChain = Promise.resolve();
      let __pageLockOwner = "";
      ${extractFn(monitorSrc, 'withPageLock')}
      return withPageLock;
    `)();
    const order = [];
    const p1 = withPageLock('scanOnce', async () => {
      order.push('s1');
      await new Promise(r => setTimeout(r, 30));
      order.push('e1');
      return 'ok1';
    });
    const p2 = withPageLock('filtertree', async () => {
      order.push('s2');
      throw new Error('fail2');
    }).catch(e => e.message);
    const p3 = withPageLock('diag', async () => {
      order.push('s3');
      return 'ok3';
    });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1, 'ok1');
    assert.equal(r2, 'fail2');
    assert.equal(r3, 'ok3');
    assert.deepEqual(order, ['s1', 'e1', 's2', 's3']);
  });
});

describe('monitor.cjs · 关键回归防线（加价过滤 / 降价开关 / hoursOf）', () => {
  it('加价过滤：放行手机内存/规格写法，拦截真实加价帖', () => {
    const m = monitorSrc.match(/const STORAGE_SIZES=[\s\S]*?return false;\s*\}\s*\}/);
    assert.ok(m, '加价过滤代码块应存在');
    const fn = new Function('title', 'price', 'maxPrice', `
      const task = { maxPrice };
      const it = { price };
      const mx = maxPrice;
      const sTitle = String(title);
      const reMk = /[+＋]\\s*(\\d{2,5})/g;
      const noteDrop = () => {};
      ${m[0]}
      return true;
    `);

    // 正常数码规格不误杀
    assert.equal(fn('小米14 12+256 黑色 自用99新', 3600, 3999), true);
    assert.equal(fn('华为Mate60 Pro 16+512G 国行', 3700, 3999), true);
    assert.equal(fn('iPhone 15 8G+256G 原装无拆修', 3800, 3999), true);
    assert.equal(fn('手机送原装充电头+120W快充线', 3900, 3999), true);
    assert.equal(fn('送+10000毫安充电宝', 3500, 3999), true);

    // 真加价帖精准拦截
    assert.equal(fn('iPhone duo折叠屏首发 黑色256GB +500白色256GB +500', 500, 500), false);
    assert.equal(fn('小米15 12+256G 首发抢到 +500出', 3600, 3999), false);
    assert.equal(fn('官网订单 +1000可交', 3500, 3999), false);
  });

  it('降价开关逻辑方向正确 & hoursOf 除数为 360000', () => {
    assert.match(monitorSrc, /const ren=isRenotify&&ncfg\.priceDropNotify!==false&&dropEnough;/);
    assert.match(monitorSrc, /Math\.round\(\(e\*1000-Date\.now\(\)\)\/360000\)\/10/);
  });
});
