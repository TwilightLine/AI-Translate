'use strict';
const fs = require('fs');

// 只在进程内复用译文。清理旧版本生成的明文缓存和未完成写入。
class TranslationCache {
  constructor({ filePath, maxEntries = 2000, ttlMs = 7 * 24 * 3600 * 1000 }) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.map = new Map();
    if (filePath) for (const file of [filePath, filePath + '.tmp']) {
      try { fs.unlinkSync(file); } catch (err) {
        if (err.code !== 'ENOENT') console.warn('[cache] 无法清理旧缓存');
      }
    }
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (this.ttlMs > 0 && Date.now() - entry.t > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    // LRU：命中后挪到队尾
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.v;
  }

  set(key, value) {
    if (typeof value !== 'string' || !value) return;
    this.map.delete(key);
    this.map.set(key, { v: value, t: Date.now() });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }

  clear() { this.map.clear(); }

  get size() {
    return this.map.size;
  }
}

module.exports = { TranslationCache };
