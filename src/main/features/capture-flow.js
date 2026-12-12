'use strict';

/**
 * 截屏翻译流程。
 *
 * 顺序很关键：**先关掉遮罩，等合成器刷新，再抓屏**。旧实现在遮罩还亮着时抓图，
 * 结果 OCR 拿到的是「整体变暗 + 带虚线框」的截图。
 *
 * 多屏：每块显示器各开一个遮罩窗口，用户在哪块屏框选就截哪块。
 */

const { screen } = require('electron');
const { grabRegion } = require('./capture');
const { clampToWorkArea } = require('../ui/coord');

const PANEL_WIDTH = 480;
const PANEL_HEIGHT = 640;
const OVERLAY_TIMEOUT_MS = 90 * 1000;

class CaptureFlow {
  constructor({ windows, translator, config, logger = console }) {
    this.windows = windows;
    this.translator = translator;
    this.config = config;
    this.logger = logger;
    this.active = false;
    this.overlays = [];
    this.controller = null;
    this.lastDataUrl = null;
  }

  async start() {
    if (this.active) return { started: false, reason: 'busy' };
    if (!this.config.get('screenshotEnabled')) return { started: false, reason: 'disabled' };

    const displays = screen.getAllDisplays();
    if (!displays.length) return { started: false, reason: 'no-display' };

    this.active = true;
    this.overlays = [];

    for (const display of displays) {
      try {
        const win = this.windows.createOverlay(display);
        this.overlays.push(win);
        win.once('ready-to-show', () => {
          if (!win.isDestroyed()) {
            win.show();
            win.focus();
          }
        });
      } catch (err) {
        this.logger.error('[capture] 创建遮罩失败:', err.message);
      }
    }

    if (!this.overlays.length) {
      this.active = false;
      return { started: false, reason: 'overlay-failed' };
    }

    // 遮罩可能因为焦点问题收不到 Esc，用超时兜底，避免全屏层卡死
    this.timeoutTimer = setTimeout(() => {
      this.logger.warn('[capture] 框选超时，自动取消');
      this.cancel();
    }, OVERLAY_TIMEOUT_MS);
    if (typeof this.timeoutTimer.unref === 'function') this.timeoutTimer.unref();

    return { started: true };
  }

  closeOverlays() {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    for (const win of this.overlays) {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch (_) {
        /* 忽略 */
      }
    }
    this.overlays = [];
  }

  cancel() {
    this.closeOverlays();
    this.active = false;
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
  }

  /**
   * @param {{displayId?: string, region?: {x:number,y:number,width:number,height:number}}} payload
   * region 为 DIP 绝对屏幕坐标
   */
  async handleRegion(payload = {}) {
    const region = payload.region;
    if (!region || region.width <= 0 || region.height <= 0) {
      this.cancel();
      return { ok: false, error: '框选区域太小' };
    }

    // 第一步：关遮罩（grabRegion 内部还会等合成器刷新）
    this.closeOverlays();

    let dataUrl;
    try {
      dataUrl = await grabRegion({ region, displayId: payload.displayId });
    } catch (err) {
      this.active = false;
      this.logger.error('[capture] 抓屏失败:', err.message);
      await this.showPanel({ title: '截屏翻译失败', text: err.message, error: true });
      return { ok: false, error: err.message };
    }

    this.active = false;

    return this.runTranslation(dataUrl);
  }

  /** 用上一次的截图重译（换语言后重试） */
  async retryLast() {
    if (!this.lastDataUrl) return { ok: false, error: '没有可重试的截图' };
    return this.runTranslation(this.lastDataUrl);
  }

  async runTranslation(dataUrl) {
    this.lastDataUrl = dataUrl;
    const controller = new AbortController();
    this.controller = controller;

    await this.showPanel({ title: '正在识别并翻译…', text: '', streaming: true });

    try {
      const { text } = await this.translator.translateImage({
        dataUrl,
        signal: controller.signal,
        onDelta: accumulated => {
          this.windows.send('panel', 'panel:data', {
            title: '正在识别并翻译…',
            text: accumulated,
            streaming: true
          });
        }
      });
      this.windows.send('panel', 'panel:data', { title: '截屏翻译结果', text, streaming: false });
      return { ok: true, text };
    } catch (err) {
      if (err && err.name === 'AbortError') return { ok: false, error: '已取消' };
      const message = (err && err.userMessage) || (err && err.message) || '翻译失败';
      this.windows.send('panel', 'panel:data', { title: '截屏翻译失败', text: message, error: true });
      return { ok: false, error: message };
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }

  closePanel() {
    this.windows.hide('panel');
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
  }

  async showPanel(payload) {
    const bounds = this.panelBounds();
    this.windows.setSize('panel', bounds.width, bounds.height);
    this.windows.setPosition('panel', bounds.x, bounds.y);
    await this.windows.show('panel');
    this.windows.send('panel', 'panel:data', payload);
  }

  panelBounds() {
    const display = screen.getPrimaryDisplay();
    const area = display.workArea;
    const width = Math.min(PANEL_WIDTH, Math.max(360, area.width - 80));
    const height = Math.min(PANEL_HEIGHT, Math.max(360, area.height - 80));
    const x = area.x + Math.round((area.width - width) / 2);
    const y = area.y + Math.round((area.height - height) / 2);
    return clampToWorkArea({ x, y, width, height });
  }
}

module.exports = { CaptureFlow, PANEL_WIDTH, PANEL_HEIGHT };
