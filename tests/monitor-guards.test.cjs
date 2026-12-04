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
  for (const rel of ['monitor.cjs', 'notify.cjs', 'price-memory.cjs', 'guard.cjs', 'login-manual.cjs', 'publish-announce.cjs', 'src/storage.cjs', 'src/filter.cjs', 'src/browser.cjs', 'src/scanner.cjs', 'src/server.cjs', 'panel/utils.js', 'panel/seller.js', 'panel/notify-ui.js', 'panel/settings.js', 'panel/list.js', 'panel/inject.js']) {
    it(rel + ' 语法无误', () => {
      execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
    });
  }
});

describe('src/scanner.cjs · 关键回归防线（降价开关）', () => {
  it('降价开关逻辑方向正确', () => {
    const scannerSrc = fs.readFileSync(path.join(ROOT, 'src', 'scanner.cjs'), 'utf8');
    assert.match(scannerSrc, /const ren=isRenotify&&ncfg\.priceDropNotify!==false&&dropEnough;/);
  });
});
