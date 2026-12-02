'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createStorage,
  atomicWriteFileSync,
  fmtPublishAt,
  parsePublishAt,
  publishMsOf,
  hitFoundMs
} = require('../src/storage.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xy-storage-test-'));
}

describe('src/storage.cjs · 时间格式化与解析', () => {
  it('fmtPublishAt 统一输出补零日期，非法值返回空串', () => {
    const t = new Date(2026, 9, 8, 9, 5, 3).getTime(); // 2026/10/08 09:05:03
    assert.equal(fmtPublishAt(t), '2026/10/08 09:05:03');
    assert.equal(fmtPublishAt(0), '');
    assert.equal(fmtPublishAt(NaN), '');
  });

  it('parsePublishAt 兼容非补零日期、ISO 时区，并拒绝越界日期 2/30', () => {
    const expected = new Date(2026, 9, 8, 12, 35, 8).getTime();
    assert.equal(parsePublishAt('2026/10/8 12:35:08'), expected);
    assert.equal(parsePublishAt('2026-10-08 12:35:08'), expected);
    assert.equal(parsePublishAt('2026-10-21T12:00:57.276Z'), Date.parse('2026-10-21T12:00:57.276Z'));
    assert.equal(parsePublishAt(1700000000000), 1700000000000);
    assert.ok(Number.isNaN(parsePublishAt('2026/2/30 10:00:00')));
    assert.ok(Number.isNaN(parsePublishAt('')));
  });

  it('publishMsOf 与 hitFoundMs 正确按优先级提取毫秒时间戳', () => {
    const iso = '2026-10-21T08:06:25.335Z';
    assert.equal(publishMsOf({ publishTime: 123456, publishAt: '2026/10/8 12:35:08' }), 123456);
    assert.equal(publishMsOf({ publishTimeAdjusted: 654321 }), 654321);
    assert.equal(publishMsOf({ publishAt: '2026/10/8 12:35:08' }), new Date(2026, 9, 8, 12, 35, 8).getTime());
    assert.equal(hitFoundMs({ foundAt: iso }), Date.parse(iso));
    assert.equal(hitFoundMs({ foundAt: 999999 }), 999999);
    assert.equal(hitFoundMs({ publishTime: 888888 }), 888888);
  });
});

describe('src/storage.cjs · 原子读写、BOM 与 .bak 自动恢复', () => {
  it('atomicWriteFileSync 正常写盘且不留 .tmp 临时文件', () => {
    const dir = makeTempDir();
    try {
      const f = path.join(dir, 'sample.json');
      atomicWriteFileSync(f, '{"a":1}');
      assert.equal(fs.readFileSync(f, 'utf8'), '{"a":1}');
      assert.deepEqual(fs.readdirSync(dir), ['sample.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('readJSON 能剥离 UTF-8 BOM 并在主文件损坏时自动从 .bak 恢复', () => {
    const dir = makeTempDir();
    try {
      const st = createStorage({ dataDir: dir, silentConsole: true });
      const f = path.join(dir, 'config.json');
      // 带 UTF-8 BOM
      fs.writeFileSync(f, '\uFEFF{"port":59288}', 'utf8');
      assert.deepEqual(st.readJSON(f, {}), { port: 59288 });

      // writeJSON 会自动备份 .bak
      st.writeJSON(f, { port: 60000 });
      assert.equal(fs.existsSync(f + '.bak'), true);
      assert.deepEqual(st.readJSON(f, {}), { port: 60000 });

      // 模拟主文件写半截损坏 → 自动从 .bak 恢复到 { port: 59288 }
      fs.writeFileSync(f, '{"port":600', 'utf8');
      assert.deepEqual(st.readJSON(f, { fallback: true }), { port: 59288 });
      const logTxt = fs.readFileSync(path.join(dir, 'monitor.log'), 'utf8');
      assert.match(logTxt, /已自动从 \.bak 恢复/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('capHits 超过 3000 条时截断并归档去重到 hits-overflow.json', () => {
    const dir = makeTempDir();
    try {
      const st = createStorage({ dataDir: dir, silentConsole: true });
      const list = [];
      for (let i = 0; i < 3005; i++) list.push({ itemId: 'id_' + i, price: 100 });
      const kept = st.capHits(list, '单元测试');
      assert.equal(kept.length, 3000);
      assert.equal(kept[0].itemId, 'id_0');
      const ov = JSON.parse(fs.readFileSync(path.join(dir, 'hits-overflow.json'), 'utf8'));
      assert.equal(ov.length, 5);
      assert.equal(ov[0].itemId, 'id_3000');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sweepDataJunk 保留最新 1 份快照、保护 seller-blocklist.json.bak 与手工备份', () => {
    const dir = makeTempDir();
    try {
      const st = createStorage({ dataDir: dir, silentConsole: true });
      const oldTime = new Date(Date.now() - 10 * 86400000);
      const midTime = new Date(Date.now() - 2 * 86400000);
      const newTime = new Date(Date.now() - 1000);

      const snap1 = path.join(dir, 'hits.before-clear-1.json');
      const snap2 = path.join(dir, 'hits.before-clear-2.json');
      const oldBak = path.join(dir, 'seen.json.bak');
      const protectBak = path.join(dir, 'seller-blocklist.json.bak');
      const manualBak = path.join(dir, 'hits.json.bak-20261101');

      fs.writeFileSync(snap1, '[1]');
      fs.writeFileSync(snap2, '[2]');
      fs.writeFileSync(oldBak, '{}');
      fs.writeFileSync(protectBak, '{}');
      fs.writeFileSync(manualBak, '[]');

      fs.utimesSync(snap1, midTime, midTime);
      fs.utimesSync(snap2, newTime, newTime);
      fs.utimesSync(oldBak, oldTime, oldTime);
      fs.utimesSync(protectBak, oldTime, oldTime);
      fs.utimesSync(manualBak, oldTime, oldTime);

      const removed = st.sweepDataJunk('单元测试');
      assert.equal(removed, 2); // snap1 + oldBak
      assert.equal(fs.existsSync(snap1), false);
      assert.equal(fs.existsSync(snap2), true);
      assert.equal(fs.existsSync(oldBak), false);
      assert.equal(fs.existsSync(protectBak), true);
      assert.equal(fs.existsSync(manualBak), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('log 超出阈值时自动轮转为 .1', () => {
    const dir = makeTempDir();
    try {
      const logF = path.join(dir, 'monitor.log');
      const st = createStorage({
        dataDir: dir,
        logFile: logF,
        logMaxBytes: 50,
        logRotateEvery: 2,
        silentConsole: true
      });
      st.log('第一行较长日志内容用于撑过50字节阈值_1234567890');
      st.log('第二行触发轮转');
      assert.equal(fs.existsSync(logF + '.1'), true);
      assert.equal(fs.existsSync(logF), true);
      assert.match(fs.readFileSync(logF, 'utf8'), /第二行触发轮转/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
