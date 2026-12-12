'use strict';

/**
 * 翻译门面：缓存 → 去重 → 流式 → 批量并发 → 取消。
 *
 * 上层（气泡 / 整页 / 截屏 / 插件转发）只依赖这四个方法，不关心 provider 细节。
 * 旧实现里"批量失败后逐条串行重试，最坏 40 分钟挂死"的问题，由并发池 + 连续失败短路解决。
 */

const crypto = require('crypto');
const { streamChat, AiError } = require('./provider');
const { normalizeTranslation } = require('./normalize');
const {
  load,
  buildTextMessages,
  buildBatchMessages,
  buildImageMessages,
  stripCodeFences
} = require('./prompts');

const MAX_IMAGE_DATA_URL = 8 * 1024 * 1024; // 8MB，超出直接拒绝，避免无谓的费用与超时
const BATCH_CHUNK_SIZE = 20;
const DEFAULT_CONCURRENCY = 4;
const FAILURE_SHORTCIRCUIT = 3;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

async function runPool(items, limit, worker) {
  const queue = items.slice();
  const size = Math.max(1, Math.min(limit, queue.length));
  const runners = new Array(size).fill(null).map(async () => {
    while (queue.length) {
      const item = queue.shift();
      await worker(item);
    }
  });
  await Promise.all(runners);
}

class Translator {
  constructor({ config, cache, sharedDir }) {
    this.config = config;
    this.cache = cache;
    this.shared = load(sharedDir);
  }

  get prompts() {
    return this.shared.prompts;
  }

  settings() {
    return this.config.getAll();
  }

  cacheKey(kind, parts) {
    return `${kind}:${sha256(parts.join('\u0000'))}`;
  }

  readCache(key) {
    const cfg = this.settings();
    if (!cfg.cacheEnabled) return null;
    return this.cache.get(key);
  }

  writeCache(key, value) {
    const cfg = this.settings();
    if (cfg.cacheEnabled) this.cache.set(key, value);
  }

  providerOptions(cfg, messages, extra = {}) {
    return {
      baseUrl: cfg.apiBaseUrl,
      apiKey: cfg.apiKey,
      model: extra.model || cfg.textModel,
      temperature: cfg.temperature,
      messages,
      maxTokens: extra.maxTokens
    };
  }

  /**
   * 单段翻译。onDelta 每次收到「到目前为止的完整译文」，调用方直接替换即可。
   * 返回 { text, cached, deduped }。
   */
  async translate({ text, source, target, signal, onDelta } = {}) {
    const clean = String(text == null ? '' : text).trim();
    if (!clean) return { text: '', cached: false };

    const cfg = this.settings();
    if (!cfg.hasApiKey) {
      throw new AiError('尚未配置 API Key', { code: 'NO_KEY', hint: '请在设置中填写 API Key' });
    }

    const src = source || cfg.sourceLanguage;
    const tgt = target || cfg.targetLanguage;
    const key = this.cacheKey('t', [cfg.apiBaseUrl, cfg.temperature, src, tgt, cfg.textModel, clean]);

    const cached = this.readCache(key);
    if (cached != null) {
      if (onDelta) onDelta(cached, { replace: true });
      return { text: cached, cached: true };
    }

    // 同一段文本在飞：复用同一个请求，避免连点两次打两遍模型
    if (this.inflight && this.inflight.has(key)) {
      const shared = await this.inflight.get(key);
      if (onDelta) onDelta(shared, { replace: true });
      return { text: shared, cached: true, deduped: true };
    }

    if (!this.inflight) this.inflight = new Map();

    const task = (async () => {
      const messages = buildTextMessages(this.prompts, { text: clean, source: src, target: tgt });
      let accumulated = '';
      for await (const delta of streamChat({ ...this.providerOptions(cfg, messages), signal })) {
        accumulated += delta;
        // 流式阶段也清理：否则用户会先看到满屏 ** 和 \[ ，结束时才突然变干净
        if (onDelta) onDelta(normalizeTranslation(accumulated), { replace: true });
      }
      const output = normalizeTranslation(stripCodeFences(accumulated));
      if (!output) throw new AiError('模型返回了空结果', { code: 'EMPTY', hint: '可尝试更换模型' });
      return output;
    })();

    this.inflight.set(key, task);
    try {
      const output = await task;
      this.writeCache(key, output);
      return { text: output, cached: false };
    } finally {
      this.inflight.delete(key);
    }
  }

  /** 图片翻译（OCR + 翻译）。缓存键用整图哈希，不再取尾部片段。 */
  async translateImage({ dataUrl, target, signal, onDelta } = {}) {
    const image = String(dataUrl || '');
    if (!image.startsWith('data:image/')) {
      throw new AiError('图片格式不正确', { code: 'BAD_IMAGE', hint: '请重新截图' });
    }
    if (image.length > MAX_IMAGE_DATA_URL) {
      throw new AiError('截图过大', { code: 'IMAGE_TOO_LARGE', hint: '请缩小框选范围' });
    }

    const cfg = this.settings();
    if (!cfg.hasApiKey) {
      throw new AiError('尚未配置 API Key', { code: 'NO_KEY', hint: '请在设置中填写 API Key' });
    }

    const tgt = target || cfg.targetLanguage;
    const key = this.cacheKey('i', [cfg.apiBaseUrl, cfg.temperature, tgt, cfg.visionModel, sha256(image)]);

    const cached = this.readCache(key);
    if (cached != null) {
      if (onDelta) onDelta(cached, { replace: true });
      return { text: cached, cached: true };
    }

    const messages = buildImageMessages(this.prompts, { dataUrl: image, target: tgt });
    let accumulated = '';
    for await (const delta of streamChat({
      ...this.providerOptions(cfg, messages, { model: cfg.visionModel }),
      signal
    })) {
      accumulated += delta;
      if (onDelta) onDelta(normalizeTranslation(accumulated), { replace: true });
    }
    const output = normalizeTranslation(stripCodeFences(accumulated));
    if (!output) throw new AiError('没有识别到文字', { code: 'EMPTY_OCR', hint: '请确认框选区域包含文字' });

    this.writeCache(key, output);
    return { text: output, cached: false };
  }

  /**
   * 批量翻译。返回与输入等长的数组，失败项回退为原文（而不是 null）。
   * onProgress(done, total) 用于驱动进度条。
   */
  async translateBatch({ texts, source, target, signal, onProgress, concurrency = DEFAULT_CONCURRENCY } = {}) {
    const list = Array.isArray(texts) ? texts.map(item => String(item == null ? '' : item)) : [];
    const results = new Array(list.length).fill('');

    const cfg = this.settings();
    const src = source || cfg.sourceLanguage;
    const tgt = target || cfg.targetLanguage;
    const model = cfg.textModel;

    const pending = [];
    for (let i = 0; i < list.length; i++) {
      const clean = list[i].trim();
      if (!clean) continue;
      const key = this.cacheKey('t', [cfg.apiBaseUrl, cfg.temperature, src, tgt, model, clean]);
      const hit = this.readCache(key);
      if (hit != null) results[i] = hit;
      else pending.push(i);
    }

    if (!pending.length) {
      if (onProgress) onProgress(list.length, list.length);
      return results;
    }

    const chunks = [];
    for (let i = 0; i < pending.length; i += BATCH_CHUNK_SIZE) {
      chunks.push(pending.slice(i, i + BATCH_CHUNK_SIZE));
    }

    let done = list.length - pending.length;
    let consecutiveFailures = 0;

    await runPool(chunks, concurrency, async chunk => {
      if (signal && signal.aborted) return;
      if (consecutiveFailures >= FAILURE_SHORTCIRCUIT) return;

      try {
        const mapped = await this.translateChunk({ chunk, list, src, tgt, cfg, signal });
        for (const index of chunk) {
          const value = mapped.get(index);
          if (typeof value === 'string' && value) {
            results[index] = normalizeTranslation(value);
            this.writeCache(this.cacheKey('t', [cfg.apiBaseUrl, cfg.temperature, src, tgt, model, list[index].trim()]), value);
          }
        }
        consecutiveFailures = 0;
      } catch (err) {
        consecutiveFailures += 1;
        if (err && err.name === 'AbortError') return;
        // 服务端错误与限流不应放大成多次独立请求。
        if (err?.status) throw err;
        if (err?.code === 'NETWORK') return;
        // 整块失败：降级为单条（仍受并发与短路约束）
        for (const index of chunk) {
          if (signal && signal.aborted) break;
          try {
            const single = await this.translate({ text: list[index], source: src, target: tgt, signal });
            results[index] = single.text;
          } catch (inner) {
            if (inner && inner.name === 'AbortError') break;
            if (inner?.status) throw inner;
            results[index] = list[index];
          }
        }
      } finally {
        done += chunk.length;
        if (onProgress) onProgress(done, list.length);
      }
    });

    // 失败项回退为原文；纯空白项保持空白，不要把空格当译文塞回页面
    for (let i = 0; i < list.length; i++) {
      if (!results[i] && list[i].trim()) results[i] = list[i];
    }
    return results;
  }

  async translateChunk({ chunk, list, src, tgt, cfg, signal }) {
    const items = chunk.map(index => ({ id: index, text: list[index].trim() }));
    const messages = buildBatchMessages(this.prompts, { items, source: src, target: tgt });

    let raw = '';
    for await (const delta of streamChat({ ...this.providerOptions(cfg, messages), signal })) {
      raw += delta;
    }

    const parsed = JSON.parse(stripCodeFences(raw));
    if (!Array.isArray(parsed)) throw new AiError('批量返回结构异常', { code: 'BATCH_FORMAT' });

    const mapped = new Map();
    for (const item of parsed) {
      if (!item || item.id === undefined) continue;
      const id = Number(item.id);
      if (!Number.isFinite(id)) continue;
      const text = item.text != null ? String(item.text) : '';
      if (text) mapped.set(id, text);
    }

    if (!mapped.size) throw new AiError('批量返回为空', { code: 'BATCH_EMPTY' });
    return mapped;
  }

  clearInflight() {
    if (this.inflight) this.inflight.clear();
  }
}

module.exports = { Translator, runPool, sha256 };
