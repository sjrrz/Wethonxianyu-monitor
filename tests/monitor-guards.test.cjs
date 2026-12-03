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
  for (const rel of ['monitor.cjs', 'notify.cjs', 'price-memory.cjs', 'guard.cjs', 'login-manual.cjs', 'publish-announce.cjs', 'src/storage.cjs', 'src/filter.cjs', 'src/browser.cjs', 'panel/inject.js']) {
    it(rel + ' 语法无误', () => {
      execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
    });
  }
});

describe('monitor.cjs · 安全护栏', () => {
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
});

describe('monitor.cjs · 关键回归防线（降价开关）', () => {
  it('降价开关逻辑方向正确', () => {
    assert.match(monitorSrc, /const ren=isRenotify&&ncfg\.priceDropNotify!==false&&dropEnough;/);
  });
});
