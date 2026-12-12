'use strict';

/**
 * 气泡流程状态机。
 *
 * 旧实现用一个全局可变对象 pendingSelection，被 7 个函数读写，竞态问题反复出现
 * （气泡弹出又消失、圆点重现、固定态丢失）。这里改成显式状态机 + 单调递增的 seq：
 * 所有异步回调落地前都要核对 seq，过期结果直接丢弃。
 *
 * 状态：idle → selecting（圆点已出现，后台翻译中）→ showing（气泡可见）
 *       任一状态可进入 pinned（固定），固定态不响应「点击别处」。
 */

const { clampToWorkArea, getWorkArea } = require('./coord');

const Phase = Object.freeze({
  IDLE: 'idle',
  SELECTING: 'selecting',
  SHOWING: 'showing',
  PINNED: 'pinned'
});

const MARKER_SIZE = 28;
const BUBBLE_WIDTH = 420;
const BUBBLE_MIN_HEIGHT = 96;
const BUBBLE_MAX_HEIGHT = 560;
const MARKER_TTL_MS = 15000;
// 气泡从选区右下角展开时，与选区右端保留的重叠量（视觉上"咬住"右下角）
const CORNER_OVERLAP = 40;
const EDGE_MARGIN = 8;

function normalizeAnchor({ rect, point }) {
  if (rect && rect.width > 0 && rect.height > 0) {
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }
  if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
    return { x: point.x, y: point.y, width: 0, height: 0 };
  }
  return null;
}

/**
 * 纯函数：算出气泡应该出现在哪里（不依赖 Electron，便于单测）。
 *
 * 规则：
 * 1. 默认贴选区「右下角」；
 * 2. 右边放不下 → 「左下角」；
 * 3. 下方放不下 → 翻到选区上方；
 * 4. 最后夹到工作区内，绝不越界。
 */
function computeBubbleBounds({
  anchor,
  width,
  height,
  area,
  gap = 8,
  overlap = CORNER_OVERLAP,
  margin = EDGE_MARGIN
}) {
  const maxRight = area.x + area.width - margin;
  const maxBottom = area.y + area.height - margin;
  const minLeft = area.x + margin;
  const minTop = area.y + margin;

  const hasRect = anchor.width > 0;
  const anchorRight = anchor.x + anchor.width;
  const anchorBottom = anchor.y + anchor.height;

  let x = hasRect ? anchorRight - overlap : anchor.x + 16;
  if (x + width > maxRight) {
    x = hasRect ? anchor.x - width + overlap : anchor.x - width - 16;
  }

  let y = anchorBottom + gap;
  if (y + height > maxBottom) {
    y = anchor.y - height - gap;
  }

  if (x + width > maxRight) x = maxRight - width;
  if (x < minLeft) x = minLeft;
  if (y + height > maxBottom) y = maxBottom - height;
  if (y < minTop) y = minTop;

  return { x: Math.round(x), y: Math.round(y), width, height };
}

class BubbleFlow {
  constructor({ windows, translator, config, coord, logger = console }) {
    this.windows = windows;
    this.translator = translator;
    this.config = config;
    this.coord = coord;
    this.logger = logger;

    this.phase = Phase.IDLE;
    this.seq = 0;
    this.text = '';
    this.anchor = null;
    this.result = '';
    this.error = null;
    this.done = false;
    this.controller = null;
    this.markerTimer = null;
    this.bubbleHeight = 190;
    this.pinned = false;
    this.dragging = false;
  }

  /** 拖动期间冻结尺寸：移动窗口和改尺寸同时发生会让 frameless 窗口的内容区取整异常 */
  setDragging(value) {
    this.dragging = Boolean(value);
  }

  get visible() {
    const bubble = this.windows.get('bubble');
    return Boolean(bubble && bubble.isVisible());
  }

  status() {
    return {
      phase: this.phase,
      pinned: this.pinned,
      hasText: Boolean(this.text),
      streaming: Boolean(this.controller),
      error: this.error
    };
  }

  /* ---------------- 事件入口 ---------------- */

  async handleSelection({ text, rect, point }) {
    if (!this.config.get('selectionEnabled')) return;

    // 输入一律是物理像素（UIA 矩形 / 鼠标坐标），出口一律是 DIP
    const anchor = normalizeAnchor({
      rect: rect ? this.coord.toDipRect(rect) : null,
      point: point ? this.coord.toDipPoint(point) : null
    });
    if (!anchor) return;

    this.seq += 1;
    const seq = this.seq;
    this.text = String(text || '').trim();
    if (!this.text) return;

    this.error = null;
    this.done = false;
    this.result = '';

    // 固定态：只更新内容，绝不改锚点。
    // 否则用户固定住气泡后去别处划词/点击，anchor 会被换成鼠标位置，
    // 下一次高度变化触发重定位，气泡就"跳"到鼠标旁边了。
    if (this.phase === Phase.PINNED && this.visible) {
      this.pushBubble();
      this.startTranslation(seq);
      return;
    }

    this.anchor = anchor;
    this.phase = Phase.SELECTING;
    await this.showMarker(anchor);
    this.startTranslation(seq);
  }

  async hoverMarker() {
    if (this.phase !== Phase.SELECTING) return;
    this.clearMarkerTimer();
    this.phase = Phase.SHOWING;
    this.windows.hide('marker');
    await this.windows.showInactive('bubble');
    this.pushBubble();
    this.positionBubble();
  }

  handleClear(reason = 'clear') {
    if (this.phase === Phase.PINNED) return;

    this.seq += 1;
    this.abort();
    this.clearMarkerTimer();
    this.phase = Phase.IDLE;
    this.pinned = false;
    this.windows.hide('marker');
    this.windows.hide('bubble');
    this.logger.log?.('[bubble] 收起：', reason);
  }

  dismiss() {
    this.seq += 1;
    this.abort();
    this.clearMarkerTimer();
    this.phase = Phase.IDLE;
    this.pinned = false;
    this.windows.hide('marker');
    this.windows.hide('bubble');
  }

  togglePin() {
    if (this.phase === Phase.SELECTING) {
      // 圆点还没展开就点固定：直接展开并固定
      this.hoverMarker();
    }
    this.pinned = !this.pinned;
    this.phase = this.pinned ? Phase.PINNED : Phase.SHOWING;
    if (this.pinned) this.clearMarkerTimer();
    this.pushBubble();
    return this.pinned;
  }

  /** 气泡内容高度变化（renderer 上报） */
  resizeBubble(height) {
    if (this.dragging) return; // 拖动中不改尺寸，避免与移动操作打架
    const next = Math.min(Math.max(Math.round(height), BUBBLE_MIN_HEIGHT), BUBBLE_MAX_HEIGHT);
    if (next === this.bubbleHeight) return;
    this.bubbleHeight = next;
    this.windows.setSize('bubble', BUBBLE_WIDTH, next);
    // 固定态：位置由用户手动决定，尺寸变化只向下延伸，不再自动重定位
    if (this.phase !== Phase.PINNED) this.positionBubble();
  }

  retranslate() {
    if (!this.text) return;
    this.seq += 1;
    this.result = '';
    this.error = null;
    this.done = false;
    this.pushBubble();
    this.startTranslation(this.seq);
  }

  /** 用户手动拖动气泡后，停止跟随选区自动定位 */
  markManualPosition() {
    this.anchor = null;
  }

  /* ---------------- 内部 ---------------- */

  async showMarker(anchor) {
    const position = this.computeMarkerPosition(anchor);
    this.windows.setPosition('marker', position.x, position.y);
    await this.windows.showInactive('marker');
    this.windows.send('marker', 'marker:state', { armedAt: Date.now() });

    this.clearMarkerTimer();
    this.markerTimer = setTimeout(() => {
      if (this.phase === Phase.SELECTING) this.handleClear('marker-timeout');
    }, MARKER_TTL_MS);
    if (typeof this.markerTimer.unref === 'function') this.markerTimer.unref();
  }

  clearMarkerTimer() {
    if (this.markerTimer) {
      clearTimeout(this.markerTimer);
      this.markerTimer = null;
    }
  }

  computeMarkerPosition(anchor) {
    let x;
    let y;
    if (anchor.width > 0) {
      x = anchor.x + anchor.width - MARKER_SIZE + 4;
      y = anchor.y - MARKER_SIZE - 4;
    } else {
      x = anchor.x + 10;
      y = anchor.y - MARKER_SIZE - 6;
    }
    return clampToWorkArea({ x, y, width: MARKER_SIZE, height: MARKER_SIZE });
  }

  /**
   * 定位规则见 computeBubbleBounds。
   */
  positionBubble() {
    if (!this.anchor) return;
    const area = getWorkArea({ x: this.anchor.x, y: this.anchor.y });
    const bounds = computeBubbleBounds({
      anchor: this.anchor,
      width: BUBBLE_WIDTH,
      height: this.bubbleHeight,
      area
    });
    this.applyBubblePosition(bounds);
  }

  applyBubblePosition(bounds) {
    this.windows.setSize('bubble', bounds.width, bounds.height);
    this.windows.setPosition('bubble', bounds.x, bounds.y);
  }

  pushBubble() {
    this.windows.send('bubble', 'bubble:data', {
      original: this.text,
      text: this.error || this.result,
      streaming: !this.done && !this.error,
      error: Boolean(this.error),
      pinned: this.pinned
    });
  }

  abort() {
    if (this.controller) {
      try {
        this.controller.abort();
      } catch (_) {
        /* 忽略 */
      }
      this.controller = null;
    }
  }

  async startTranslation(seq) {
    this.abort();
    const controller = new AbortController();
    this.controller = controller;

    try {
      const { text } = await this.translator.translate({
        text: this.text,
        signal: controller.signal,
        onDelta: accumulated => {
          if (this.seq !== seq) return;
          this.result = accumulated;
          if (this.phase === Phase.SHOWING || this.phase === Phase.PINNED) this.pushBubble();
        }
      });
      if (this.seq !== seq) return;
      this.result = text;
      this.done = true;
      if (this.phase === Phase.SHOWING || this.phase === Phase.PINNED) this.pushBubble();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (this.seq !== seq) return;
      this.error = (err && err.userMessage) || (err && err.message) || '翻译失败';
      this.done = true;
      // 落日志，方便用户反馈"翻译失败"时定位（不记录原文）
      this.logger.warn('[bubble] 翻译失败:', {
        message: err && err.message,
        code: err && err.code,
        hint: err && err.hint,
        detail: String((err && err.detail) || '').slice(0, 200)
      });
      if (this.phase === Phase.SHOWING || this.phase === Phase.PINNED) this.pushBubble();
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }
}

module.exports = {
  BubbleFlow,
  Phase,
  computeBubbleBounds,
  MARKER_SIZE,
  BUBBLE_WIDTH,
  BUBBLE_MIN_HEIGHT,
  BUBBLE_MAX_HEIGHT
};
