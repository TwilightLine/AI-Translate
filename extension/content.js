'use strict';

/**
 * 网页内容脚本。
 *
 * 三块能力互不依赖：
 *   Selection —— 划词：只在检测到真实选区时触发，气泡用 Shadow DOM 隔离样式
 *   Page      —— 整页翻译：可还原（保存原文）、可取消、双语模式不破坏原 DOM
 *   Shot      —— 网页截图翻译：截当前标签页，叠加框选层，裁剪后交给后台识别
 *
 * 全程不写 document.body 的全局样式，不替换整段 HTML，避免"翻译完页面就坏了"。
 */

(() => {
  if (window.__aitLoaded) return;
  window.__aitLoaded = true;

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED',
    'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'CODE', 'PRE', 'KBD', 'SAMP'
  ]);

  const SKIP_SELECTOR = '[aria-hidden="true"], .ait-tr, [data-ait-ignore]';



  /* ---------------- 基础工具 ---------------- */

  function sendMessage(message) {
    return chrome.runtime.sendMessage(message).catch(err => ({
      ok: false,
      error: (err && err.message) || '与后台通信失败'
    }));
  }

  async function getSettings() {
    const response = await sendMessage({ type: 'ait:settings:get' });
    if (!response?.ok) throw new Error(response?.error || '无法读取翻译设置');
    return response.settings;
  }

  function isVisible(element) {
    if (!element) return false;
    if (typeof element.checkVisibility === 'function') {
      try {
        return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      } catch (_) {
        /* 落到下一层判断 */
      }
    }
    return element.getClientRects().length > 0;
  }

  function isEditable(node) {
    const element = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
    if (!element || !element.closest) return false;
    return Boolean(element.closest('input, textarea, [contenteditable=""], [contenteditable="true"]'));
  }

  function hasLetters(text) {
    return /[\u4e00-\u9fa5a-zA-Z\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff]/.test(text);
  }

  function viewportRect(rect) {
    const clampTop = Math.max(8, Math.min(rect.top, window.innerHeight - 60));
    const clampLeft = Math.max(8, Math.min(rect.left, window.innerWidth - 80));
    return { top: clampTop, left: clampLeft, width: Math.max(0, rect.width), height: Math.max(0, rect.height) };
  }

  /* ---------------- 气泡 ---------------- */

  class Bubble {
    constructor() {
      this.host = document.createElement('div');
      this.host.setAttribute('data-ait-ignore', '1');
      this.host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
      this.shadow = this.host.attachShadow({ mode: 'closed' });

      const style = document.createElement('style');
      style.textContent = `
        :host { all: initial; }
        .card {
          position: fixed; width: 380px; max-width: calc(100vw - 24px);
          box-sizing: border-box; pointer-events: auto;
          background: #202327; border: 1px solid #3a4046; border-radius: 10px;
          color: #e6e6e6; overflow: hidden;
          font: 13px/1.6 "Segoe UI", "Microsoft YaHei", sans-serif;
        }
        .head {
          display: flex; align-items: center; gap: 6px;
          height: 30px; padding: 0 8px 0 12px;
          background: #25292e; border-bottom: 1px solid #2c3136;
          font-size: 11px; color: #6fbfae; letter-spacing: .4px;
        }
        .head .spacer { flex: 1; }
        .btn {
          border: 0; background: transparent; color: #8b9298;
          font: inherit; font-size: 12px; padding: 4px 7px;
          border-radius: 4px; cursor: pointer;
        }
        .btn:hover { background: #32373d; color: #fff; }
        .body { padding: 10px 14px 12px; max-height: 46vh; overflow: auto; }
        .original {
          font-size: 12px; color: #8b9298; line-height: 1.5;
          padding-bottom: 8px; margin-bottom: 8px; border-bottom: 1px solid #2c3136;
          max-height: 76px; overflow: auto; word-break: break-word;
        }
        .original:empty { display: none; }
        .result { white-space: pre-wrap; word-break: break-word; user-select: text; }
        .result.error { color: #e08c8c; }
        .result.placeholder { color: #6b7178; }
        .caret {
          display: inline-block; width: 5px; height: 13px; margin-left: 1px;
          background: #6fbfae; vertical-align: -2px;
          animation: blink 1s steps(2, start) infinite;
        }
        @keyframes blink { 0%,100% { opacity: 1; } 50% { opacity: 0; } }
        .foot {
          display: flex; align-items: center; gap: 8px;
          padding: 6px 12px; border-top: 1px solid #2c3136;
          font-size: 11px; color: #6b7178;
        }
        .foot .spacer { flex: 1; }
        .status {
          position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%);
          pointer-events: none; padding: 9px 18px; border-radius: 20px;
          background: #202327; border: 1px solid #3a4046; color: #d6dade;
          font: 12px/1.5 "Segoe UI", "Microsoft YaHei", sans-serif;
          max-width: 70vw; text-align: center;
        }
        .status.error { color: #e08c8c; border-color: #5a3a3d; }
      `;

      const card = document.createElement('div');
      card.className = 'card';
      card.style.display = 'none';

      const head = document.createElement('div');
      head.className = 'head';
      const title = document.createElement('span');
      title.textContent = 'AI 翻译';
      const spacer = document.createElement('span');
      spacer.className = 'spacer';
      const copyBtn = document.createElement('button');
      copyBtn.className = 'btn';
      copyBtn.textContent = '复制';
      const closeBtn = document.createElement('button');
      closeBtn.className = 'btn';
      closeBtn.textContent = '×';
      head.append(title, spacer, copyBtn, closeBtn);

      const body = document.createElement('div');
      body.className = 'body';
      const originalEl = document.createElement('div');
      originalEl.className = 'original';
      const resultEl = document.createElement('div');
      resultEl.className = 'result placeholder';
      body.append(originalEl, resultEl);

      const foot = document.createElement('div');
      foot.className = 'foot';
      const statusEl = document.createElement('span');
      const footSpacer = document.createElement('span');
      footSpacer.className = 'spacer';
      const hint = document.createElement('span');
      hint.textContent = 'Esc 关闭';
      foot.append(statusEl, footSpacer, hint);

      card.append(head, body, foot);
      this.shadow.append(style, card);

      this.statusEl = document.createElement('div');
      this.statusEl.className = 'status';
      this.statusEl.style.display = 'none';
      this.shadow.append(this.statusEl);

      this.card = card;
      this.originalEl = originalEl;
      this.resultEl = resultEl;
      this.statusText = statusEl;
      this.current = '';

      closeBtn.addEventListener('click', () => this.hide());
      copyBtn.addEventListener('click', async () => {
        if (!this.current) return;
        try {
          await navigator.clipboard.writeText(this.current);
          copyBtn.textContent = '已复制';
          setTimeout(() => {
            copyBtn.textContent = '复制';
          }, 1200);
        } catch (_) {
          copyBtn.textContent = '复制失败';
          setTimeout(() => {
            copyBtn.textContent = '复制';
          }, 1500);
        }
      });

      document.documentElement.appendChild(this.host);
    }

    ensureAttached() {
      if (!this.host.isConnected) document.documentElement.appendChild(this.host);
    }

    position(anchor) {
      const width = 380;
      const card = this.card;
      card.style.display = 'block';
      const height = card.offsetHeight || 160;

      let left = anchor.left;
      let top = anchor.top + anchor.height + 10;

      if (top + height > window.innerHeight - 8) top = Math.max(8, anchor.top - height - 10);
      if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - width - 8);

      card.style.left = `${Math.round(left)}px`;
      card.style.top = `${Math.round(top)}px`;
    }

    show({ anchor, original, text, streaming, error, status }) {
      this.ensureAttached();
      this.current = text || '';
      this.originalEl.textContent = original || '';
      this.resultEl.textContent = text || (streaming ? '' : '—');
      this.resultEl.classList.toggle('error', Boolean(error));
      this.resultEl.classList.toggle('placeholder', !text && Boolean(streaming));

      if (streaming && text) {
        const caret = document.createElement('span');
        caret.className = 'caret';
        this.resultEl.appendChild(caret);
      }

      this.statusText.textContent = status || (streaming ? '正在翻译' : error ? '失败' : '已完成');
      this.position(anchor || { left: 24, top: 24, width: 0, height: 0 });
    }

    update({ text, streaming, error, status }) {
      this.current = text || '';
      this.resultEl.textContent = this.current || (streaming ? '' : '—');
      this.resultEl.classList.toggle('error', Boolean(error));
      this.resultEl.classList.toggle('placeholder', !this.current && Boolean(streaming));
      if (streaming && this.current) {
        const caret = document.createElement('span');
        caret.className = 'caret';
        this.resultEl.appendChild(caret);
      }
      if (status) this.statusText.textContent = status;
    }

    hide() {
      this.card.style.display = 'none';
      this.current = '';
    }

    get visible() {
      return this.card.style.display !== 'none';
    }

    toast(message, isError) {
      this.ensureAttached();
      this.statusEl.textContent = message;
      this.statusEl.classList.toggle('error', Boolean(isError));
      this.statusEl.style.display = 'block';
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => {
        this.statusEl.style.display = 'none';
      }, isError ? 5000 : 2600);
    }
  }

  const bubble = new Bubble();

  /* ---------------- 划词 ---------------- */

  const Selection = {
    port: null,
    lastText: '',
    lastAt: 0,
    timer: null,

    start() {
      document.addEventListener('mouseup', event => this.onMouseUp(event), true);
      document.addEventListener('mousedown', event => this.onMouseDown(event), true);
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape') this.cancel();
      });
    },

    onMouseDown(event) {
      if (event.target && event.target.closest && event.target.closest('[data-ait-ignore]')) return;
      // 点击页面其它位置收起气泡（选区重新开始时会再打开）
      if (bubble.visible) bubble.hide();
    },

    onMouseUp(event) {
      if (event.button !== 0) return;
      if (event.target && event.target.closest && event.target.closest('[data-ait-ignore]')) return;
      if (isEditable(event.target)) return;

      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.handleSelection(), 80);
    },

    async handleSelection() {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;

      const text = String(selection.toString() || '').trim();
      if (!text || text.length > 2000) return;
      if (!hasLetters(text)) return;
      if (selection.anchorNode && isEditable(selection.anchorNode)) return;

      if (text === this.lastText && Date.now() - this.lastAt < 800) return;
      this.lastText = text;
      this.lastAt = Date.now();

      let rect;
      try {
        rect = selection.getRangeAt(0).getBoundingClientRect();
      } catch (_) {
        return;
      }
      if (!rect || (rect.width === 0 && rect.height === 0)) return;

      await this.translate(text, viewportRect(rect));
    },

    async translate(text, anchor) {
      this.cancel();
      const cfg = await getSettings();

      bubble.show({
        anchor,
        original: text,
        text: '',
        streaming: true,
        status: '正在翻译'
      });

      const port = chrome.runtime.connect({ name: 'ait-translate' });
      this.port = port;

      port.onMessage.addListener(message => {
        if (message.type === 'delta') {
          bubble.update({ text: message.text, streaming: true });
        } else if (message.type === 'done') {
          bubble.update({ text: message.text, streaming: false, status: '已完成' });
          port.disconnect();
          this.port = null;
        } else if (message.type === 'error') {
          bubble.update({ text: message.error, streaming: false, error: true, status: '翻译失败' });
          port.disconnect();
          this.port = null;
        }
      });

      port.onDisconnect.addListener(() => {
        if (this.port === port) this.port = null;
      });

      port.postMessage({
        type: 'start',
        text,
        source: cfg.sourceLanguage,
        target: cfg.targetLanguage
      });
    },

    cancel() {
      if (this.port) {
        try {
          this.port.postMessage({ type: 'cancel' });
          this.port.disconnect();
        } catch (_) {
          /* 忽略 */
        }
        this.port = null;
      }
    }
  };

  /* ---------------- 整页翻译 ---------------- */

  const Page = {
    records: new Map(),   // TextNode -> { original, mode }
    spans: new WeakMap(), // TextNode -> 插入的译文节点
    running: false,
    cancelled: false,
    translated: false,
    observer: null,
    autoTimer: null,

    eligible(node) {
      const parent = node.parentElement;
      return parent && !SKIP_TAGS.has(parent.tagName) && !parent.isContentEditable &&
        !parent.closest(SKIP_SELECTOR) && !this.records.has(node) &&
        node.nodeValue?.trim().length >= 2 && hasLetters(node.nodeValue) && isVisible(parent);
    },

    collect(root) {
      const nodes = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: node => this.eligible(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
      });

      let current;
      while ((current = walker.nextNode())) nodes.push(current);
      return nodes;
    },

    async translatePage() {
      if (this.running) {
        this.stop();
        return;
      }

      const nodes = this.collect(document.body);
      if (!nodes.length) {
        bubble.toast('没有找到可翻译的文本', true);
        return;
      }
      await this.translateNodes(nodes);
    },

    async translateNodes(nodes) {
      if (!nodes.length || this.running) return;
      this.running = true;
      this.cancelled = false;
      const job = this.job = crypto.getRandomValues(new Uint32Array(4)).join('-');
      const active = () => this.job === job && !this.cancelled;
      try {
        const cfg = await getSettings();
        if (!active()) return;
        const unique = new Map();
        for (const node of nodes) {
          const text = node.nodeValue.trim();
          if (!text) continue;
          if (!unique.has(text)) unique.set(text, { text, nodes: [] });
          unique.get(text).nodes.push(node);
        }
        const queue = new Set(unique.values());
        let ordered = [];
        let offset = 0;
        let scroll = NaN;
        const retry = [];
        let limit = Math.max(1, Math.min(5, Math.floor(Number(cfg.pageConcurrency) || 3)));
        let first = true;
        let failed = 0;
        let pauseUntil = 0;
        const take = () => {
          if (retry.length) return retry.shift();
          // 同一滚动位置只扫描一次，避免长文每批重复读取布局。
          if (scroll !== window.scrollY) {
            scroll = window.scrollY;
            const visible = [];
            const rest = [];
            for (const item of queue) {
              const onScreen = item.nodes.some(node => {
                const rect = node.parentElement?.getBoundingClientRect();
                return rect && rect.bottom > 0 && rect.top < window.innerHeight;
              });
              (onScreen ? visible : rest).push(item);
            }
            ordered = visible.concat(rest);
            offset = 0;
          }
          const max = first ? 6 : 20;
          const budget = first ? 800 : 3000;
          first = false;
          let size = 0;
          const batch = [];
          while (offset < ordered.length && batch.length < max) {
            const item = ordered[offset];
            if (batch.length && size + item.text.length > budget) break;
            size += item.text.length;
            batch.push(item);
            queue.delete(item);
            offset++;
          }
          return batch;
        };
        bubble.toast('正在翻译，按 Esc 停止');
        const runBatch = async batch => {
          const response = await sendMessage({
            type: 'ait:translate:batch', job,
            texts: batch.map(item => item.text),
            source: cfg.sourceLanguage, target: cfg.targetLanguage
          });
          if (!active()) return;
          if (response?.status === 429 && !(response.retryMs > 30000)) {
            limit = 1;
            pauseUntil = Math.max(pauseUntil, Date.now() + Math.max(2000, response.retryMs || 0));
            if (!batch.some(item => item.retried)) {
              for (const item of batch) item.retried = true;
              retry.push(batch);
              return;
            }
          }
          if (!response?.ok) throw new Error(response?.error || '接口无响应');
          batch.forEach(({text, nodes}, i) => {
            const result = response.results?.[i];
            if (!result) { failed += nodes.length; return; }
            for (const node of nodes) {
              if (node.isConnected && node.nodeValue.trim() === text && result !== text) {
                this.apply(node, result, cfg.renderMode);
              }
            }
          });
        };
        const pending = new Set();
        let failure;
        while (!failure && active() && (queue.size || retry.length || pending.size)) {
          while (!failure && active() && (queue.size || retry.length) && pending.size < limit) {
            if (pauseUntil > Date.now()) {
              await new Promise(resolve => setTimeout(resolve, pauseUntil - Date.now()));
              continue;
            }
            const request = runBatch(take()).catch(error => { failure = error; }).finally(() => pending.delete(request));
            pending.add(request);
          }
          if (pending.size) await Promise.race(pending);
        }
        if (failure) throw failure;
        if (active()) bubble.toast(failed ? failed + ' 段未完成，可重试' : '翻译完成', !!failed);
      } catch (error) {
        if (active()) {
          this.stop();
          bubble.toast('翻译失败：' + error.message, true);
        }
      } finally {
        if (this.job === job) {
          this.running = false;
          this.translated = this.records.size > 0;
          if (this.translated && !this.cancelled) this.watchDynamic();
        }
      }
    },

    apply(node, translated, mode) {
      if (!node.isConnected) return;
      if (!this.records.has(node)) {
        this.records.set(node, { original: node.nodeValue, mode: mode === 'bilingual' ? 'bilingual' : 'replace' });
      }

      if (mode === 'bilingual') {
        let span = this.spans.get(node);
        if (!span || !span.isConnected) {
          span = document.createElement('span');
          span.className = 'ait-tr';
          span.setAttribute('data-ait-ignore', '1');
          span.style.cssText = 'color:inherit;opacity:.9;border-bottom:1px dashed rgba(78,201,176,.4);';
          if (node.parentNode) node.parentNode.insertBefore(span, node.nextSibling);
          this.spans.set(node, span);
        }
        span.textContent = ` ${translated}`;
        return;
      }

      node.nodeValue = node.nodeValue.replace(/\S[\s\S]*\S|\S/, () => translated);
    },

    restore() {
      this.stop();
      this.observer?.disconnect();
      this.observer = null;
      for (const [node, record] of this.records) {
        if (record.mode === 'replace' && node.isConnected) node.nodeValue = record.original;
        const span = this.spans.get(node);
        if (span && span.isConnected) span.remove();
      }
      this.records.clear();
      this.spans = new WeakMap();
      this.translated = false;
      bubble.toast('已恢复原文');
    },

    stop() {
      clearTimeout(this.autoTimer);
      this.cancelled = true;
      if (this.running) {
        this.running = false;
        sendMessage({ type: 'ait:batch:cancel', job: this.job });
        bubble.toast('已停止翻译');
      }
    },

    watchDynamic() {
      if (this.observer) return;
      const added = new Set();
      this.observer = new MutationObserver(mutations => {
        if (!this.translated || this.cancelled) return;
        if (this.running) return;


        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            if (node.nodeType === Node.TEXT_NODE) {
              if (this.eligible(node)) added.add(node);
            } else if (node.nodeType === Node.ELEMENT_NODE) {
              for (const child of this.collect(node)) added.add(child);
            }
          }
        }
        if (!added.size) return;

        clearTimeout(this.autoTimer);
        this.autoTimer = setTimeout(() => {
          getSettings().then(cfg => {
            const fresh = [...added].filter(node => node.isConnected && this.eligible(node));
            added.clear();
            if (!cfg.autoTranslate || this.running || this.cancelled || !this.translated) return;
            if (fresh.length) this.translateNodes(fresh);
          }).catch(() => {});
        }, 1200);
      });

      this.observer.observe(document.body, { childList: true, subtree: true });
    }
  };

  /* ---------------- 截图翻译 ---------------- */

  const Shot = {
    overlay: null,
    anchorPoint: null,
    currentPoint: null,
    pending: false,

    async start() {
      if (this.overlay || this.pending) return;
      this.pending = true;
      try {
        const response = await sendMessage({ type: 'ait:capture' });
        if (!response || !response.ok) {
          bubble.toast(`截图失败：${(response && response.error) || '未知错误'}`, true);
          return;
        }
        this.open(response.dataUrl);
      } finally {
        this.pending = false;
      }
    },

    open(dataUrl) {
      const host = document.createElement('div');
      host.setAttribute('data-ait-ignore', '1');
      host.style.cssText = 'position:fixed;inset:0;z-index:2147483646;cursor:crosshair;';
      const shadow = host.attachShadow({ mode: 'closed' });

      const style = document.createElement('style');
      style.textContent = `
        :host { all: initial; }
        img, canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
        img { pointer-events: none; user-select: none; }
        .tip {
          position: absolute; top: 20px; left: 50%; transform: translateX(-50%);
          padding: 7px 16px; border-radius: 18px;
          background: rgba(24,26,30,.92); border: 1px solid #3a4046;
          color: #d6dade; font: 12px/1.4 "Segoe UI","Microsoft YaHei",sans-serif;
          pointer-events: none; white-space: nowrap;
        }
        .size {
          position: absolute; padding: 3px 8px; border-radius: 4px;
          background: rgba(24,26,30,.92); border: 1px solid #3a4046;
          color: #9aa0a6; font: 11px/1.4 Consolas, monospace;
          pointer-events: none;
        }
      `;

      const img = document.createElement('img');
      img.src = dataUrl;

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');

      const tip = document.createElement('div');
      tip.className = 'tip';
      tip.textContent = '拖拽框选要翻译的区域 · Esc 取消';

      const sizeTag = document.createElement('div');
      sizeTag.className = 'size';
      sizeTag.style.display = 'none';

      shadow.append(style, img, canvas, tip, sizeTag);
      document.documentElement.appendChild(host);

      this.overlay = { host, img, canvas, ctx, sizeTag };
      this.anchorPoint = null;
      this.currentPoint = null;

      const resize = () => {
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
        this.draw();
      };
      this._resize = resize;
      window.addEventListener('resize', resize);
      resize();

      let dragging = false;

      canvas.addEventListener('mousedown', event => {
        if (event.button !== 0) return;
        dragging = true;
        this.anchorPoint = { x: event.clientX, y: event.clientY };
        this.currentPoint = { ...this.anchorPoint };
        this.draw();
      });

      canvas.addEventListener('mousemove', event => {
        if (!dragging) return;
        this.currentPoint = { x: event.clientX, y: event.clientY };
        this.draw();
        this.updateSizeTag();
      });

      canvas.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        const rect = this.selection();
        if (!rect || rect.width < 8 || rect.height < 8) {
          this.close();
          return;
        }
        this.cropAndTranslate(rect);
      });

      canvas.addEventListener('contextmenu', event => {
        event.preventDefault();
        this.close();
      });

      this._keyHandler = event => {
        if (event.key === 'Escape') this.close();
      };
      document.addEventListener('keydown', this._keyHandler, true);
    },

    selection() {
      if (!this.anchorPoint || !this.currentPoint) return null;
      return {
        x: Math.min(this.anchorPoint.x, this.currentPoint.x),
        y: Math.min(this.anchorPoint.y, this.currentPoint.y),
        width: Math.abs(this.currentPoint.x - this.anchorPoint.x),
        height: Math.abs(this.currentPoint.y - this.anchorPoint.y)
      };
    },

    draw() {
      const overlay = this.overlay;
      if (!overlay) return;
      const { ctx, canvas } = overlay;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = 'rgba(10,12,14,0.45)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const rect = this.selection();
      if (!rect) return;
      ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
      ctx.strokeStyle = '#4ec9b0';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.width - 1, rect.height - 1);
    },

    updateSizeTag() {
      const overlay = this.overlay;
      const rect = this.selection();
      if (!overlay || !rect) return;
      if (rect.width < 6 || rect.height < 6) {
        overlay.sizeTag.style.display = 'none';
        return;
      }
      overlay.sizeTag.style.display = 'block';
      overlay.sizeTag.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
      overlay.sizeTag.style.left = `${Math.max(4, rect.x)}px`;
      overlay.sizeTag.style.top = `${Math.max(4, rect.y > 26 ? rect.y - 24 : rect.y + rect.height + 6)}px`;
    },

    async cropAndTranslate(rect) {
      const overlay = this.overlay;
      if (!overlay) return;

      const img = overlay.img;
      const scale = img.naturalWidth / window.innerWidth;

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(rect.width * scale));
      canvas.height = Math.max(1, Math.round(rect.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(
        img,
        Math.round(rect.x * scale),
        Math.round(rect.y * scale),
        canvas.width,
        canvas.height,
        0,
        0,
        canvas.width,
        canvas.height
      );

      const dataUrl = canvas.toDataURL('image/png');
      this.close();

      bubble.show({ anchor: rect, original: '', text: '', streaming: true, status: '正在识别图片' });

      const response = await sendMessage({ type: 'ait:translate:image', dataUrl });
      if (response && response.ok) {
        bubble.update({ text: response.text, streaming: false, status: '已完成' });
      } else {
        bubble.update({
          text: (response && response.error) || '识别失败',
          streaming: false,
          error: true,
          status: '失败'
        });
      }
    },

    close() {
      if (!this.overlay) return;
      const { host } = this.overlay;
      if (host.isConnected) host.remove();
      if (this._resize) window.removeEventListener('resize', this._resize);
      if (this._keyHandler) document.removeEventListener('keydown', this._keyHandler, true);
      this.overlay = null;
      this.anchorPoint = null;
      this.currentPoint = null;
    }
  };

  /* ---------------- 消息路由 ---------------- */

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message && message.type) {
      case 'ait:ping':
        sendResponse({ ok: true });
        return false;

      case 'ait:page-translate':
        Page.translatePage();
        sendResponse({ ok: true });
        return false;

      case 'ait:page-restore':
        Page.restore();
        sendResponse({ ok: true });
        return false;

      case 'ait:translate-selection':
        if (message.text) {
          Selection.translate(String(message.text).trim(), { left: 24, top: 24, width: 0, height: 0 });
        }
        sendResponse({ ok: true });
        return false;

      case 'ait:shot':
        Shot.start();
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  });

  /* ---------------- 启动 ---------------- */

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && Page.running) Page.stop();
  });

  async function boot() {
    const cfg = await getSettings();
    if (cfg.selectionEnabled) Selection.start();
  }

  boot().catch(err => console.warn('[ait] 初始化失败:', err));
})();
