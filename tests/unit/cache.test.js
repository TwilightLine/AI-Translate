'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TranslationCache } = require('../../src/main/core/cache');

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-cache-'));
  return path.join(dir, 'cache.json');
}

test('写入后能读回，且不存在的键返回 null', () => {
  const cache = new TranslationCache({ filePath: tempFile(), debounceMs: 5 });
  cache.set('k1', '值1');
  assert.equal(cache.get('k1'), '值1');
  assert.equal(cache.get('missing'), null);
});

test('超过上限时淘汰最久未使用的条目', () => {
  const cache = new TranslationCache({ filePath: tempFile(), maxEntries: 3, debounceMs: 5 });
  cache.set('a', '1');
  cache.set('b', '2');
  cache.set('c', '3');
  cache.get('a'); // a 变成最近使用
  cache.set('d', '4'); // 应淘汰 b

  assert.equal(cache.get('b'), null);
  assert.equal(cache.get('a'), '1');
  assert.equal(cache.size, 3);
});

test('过期条目不再命中', async () => {
  const cache = new TranslationCache({ filePath: tempFile(), ttlMs: 20, debounceMs: 5 });
  cache.set('x', 'v');
  assert.equal(cache.get('x'), 'v');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(cache.get('x'), null);
});

test('落盘后新实例能加载（含过期过滤）', async () => {
  const filePath = tempFile();
  const cache = new TranslationCache({ filePath, debounceMs: 5 });
  cache.set('persist', 'ok');
  cache.flush();

  const reloaded = new TranslationCache({ filePath });
  assert.equal(reloaded.get('persist'), 'ok');

  const expired = new TranslationCache({ filePath, ttlMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(expired.get('persist'), null);
});

test('clear 会同时清空内存与磁盘', () => {
  const filePath = tempFile();
  const cache = new TranslationCache({ filePath, debounceMs: 5 });
  cache.set('a', '1');
  cache.flush();
  assert.ok(fs.existsSync(filePath));

  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(fs.existsSync(filePath), false);
});

test('文件损坏时静默降级为空缓存', () => {
  const filePath = tempFile();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '{ this is not json', 'utf8');

  const cache = new TranslationCache({ filePath });
  assert.equal(cache.size, 0);
  assert.equal(cache.get('anything'), null);
});

test('空值不写入', () => {
  const cache = new TranslationCache({ filePath: tempFile(), debounceMs: 5 });
  cache.set('empty', '');
  assert.equal(cache.get('empty'), null);
});
