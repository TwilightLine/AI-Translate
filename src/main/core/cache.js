'use strict';

/**
 * 翻译缓存：LRU + TTL + 去抖落盘。
 *
 * 旧实现的两个问题在这里一并修掉：
 * - 每写一条就同步全量写盘（批量 40 条 = 40 次全量序列化），改为去抖 1s 批量落盘；
 * - 图片缓存只用末 2000 字符做键（会串图），键由调用方用全量哈希生成。
 */

const fs = require('fs');
const path = require('path');

class TranslationCache {
  constructor({ filePath, maxEntries = 2000, ttlMs = 7 * 24 * 3600 * 1000, debounceMs = 1000 }) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.debounceMs = debounceMs;
    this.map = new Map();
    this.timer = null;
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const entries = raw && raw.entries ? raw.entries : {};
      const now = Date.now();
      for (const [key, entry] of Object.entries(entries)) {
        if (!entry || typeof entry.v !== 'string' || typeof entry.t !== 'number') continue;
        if (this.ttlMs > 0 && now - entry.t > this.ttlMs) continue;
        this.map.set(key, entry);
      }
    } catch (_) {
      this.map = new Map();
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
    this.scheduleSave();
  }

  scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.debounceMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  flush() {
    try {
      const entries = {};
      for (const [key, entry] of this.map) entries[key] = entry;
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.error('[cache] 落盘失败:', err.message);
    }
  }

  clear() {
    this.map.clear();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
    } catch (err) {
      console.error('[cache] 删除缓存失败:', err.message);
    }
  }

  get size() {
    return this.map.size;
  }
}

module.exports = { TranslationCache };
