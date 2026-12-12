'use strict';

/**
 * 划词触发层。
 *
 * 与旧实现的关键区别：
 * - uiohook 只用来回答「用户松开左键了」，**不再承担坐标换算、拖拽判定、双击判定**；
 * - 取词一律问 UIA：「现在到底有没有选区」。没有选区就什么都不做，
 *   所以双击空白、拖滚动条、拖窗口都不会再误弹圆点；
 * - 全程不模拟 Ctrl+C、不读写剪贴板，终端里划词不会触发 SIGINT。
 *
 * 如果全局钩子不可用（原生模块缺失），仍可通过快捷键手动取词，功能降级但不破坏系统行为。
 */

const { normalizeUiaResult } = require('./uia');

const MAX_SELECTION_LENGTH = 2000;
const RETRY_DELAY_MS = 140;
const NEEDS_RETRY = new Set(['no-textpattern', 'selection-failed']);
const FAIL_HINT_THRESHOLD = 3;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

let hookModule = null;
let hookLoadError = null;

try {
  hookModule = require('uiohook-napi');
} catch (err) {
  hookLoadError = err.message;
}

class SelectionWatcher {
  constructor({ uia, toDip, isOwnWindowPoint, onSelection, onClear, notify, getCopyFallback, logger = console }) {
    this.uia = uia;
    this.toDip = toDip;
    this.isOwnWindowPoint = isOwnWindowPoint;
    this.onSelection = onSelection || (() => {});
    this.onClear = onClear || (() => {});
    this.notify = notify || (() => {});
    this.getCopyFallback = getCopyFallback || (() => true);
    this.logger = logger;

    this.hook = null;
    this.reading = false;
    this.started = false;
    this.enabled = true;
    this.failStreak = 0;
    this.pressPoint = null;
    this.hintShown = false;
  }

  copyFallbackEnabled() {
    try {
      return this.getCopyFallback() !== false && typeof this.uia.copy === 'function';
    } catch (_) {
      return false;
    }
  }

  get hookAvailable() {
    return Boolean(this.hook);
  }

  get status() {
    return {
      hookAvailable: Boolean(this.hook),
      hookError: hookLoadError,
      uiaAvailable: this.uia ? this.uia.available : false,
      uiaDisabledReason: this.uia ? this.uia.disabledReason : 'not-initialized'
    };
  }

  setEnabled(value) {
    this.enabled = Boolean(value);
  }

  start() {
    if (this.started) return;
    this.started = true;

    const hook = hookModule && (hookModule.uIOhook || hookModule.uiohook);
    if (!hook || typeof hook.on !== 'function') {
      this.logger.warn('[selection] 全局鼠标钩子不可用，划词改为快捷键触发：', hookLoadError || '模块未加载');
      return;
    }

    this.hook = hook;
    hook.on('mousedown', event => this.handleMouseDown(event));
    hook.on('mouseup', event => this.handleMouseUp(event));

    try {
      hook.start();
      this.logger.log('[selection] 全局划词监听已启动');
    } catch (err) {
      this.hook = null;
      hookLoadError = err.message;
      this.logger.warn('[selection] 钩子启动失败，划词改为快捷键触发：', err.message);
    }
  }

  stop() {
    if (this.hook) {
      try {
        this.hook.stop();
      } catch (_) {
        /* 忽略 */
      }
      this.hook = null;
    }
    this.started = false;
  }

  isOwn(x, y) {
    try {
      const dip = this.toDip({ x, y });
      return this.isOwnWindowPoint(dip);
    } catch (_) {
      return false;
    }
  }

  handleMouseDown(event) {
    if (!this.enabled) return;
    if (event.button !== 1) return;
    if (this.isOwn(event.x, event.y)) return;
    // 记住按下位置：只有"拖选/多击"才允许走复制取词，
    // 否则每点一下界面都会发一次 Ctrl+C，会干扰系统复制粘贴和截图工具。
    this.pressPoint = { x: event.x, y: event.y, clicks: event.clicks || 1 };
    // 点到自己 UI 之外的位置：先收起上一次的圆点/气泡（固定态由上层决定是否保留）
    this.onClear('click-outside');
  }

  async handleMouseUp(event) {
    if (!this.enabled) return;
    if (event.button !== 1) return;
    if (this.isOwn(event.x, event.y)) return;
    if (this.reading) return;

    const press = this.pressPoint;
    this.pressPoint = null;
    const isDrag = Boolean(press) && (Math.abs(event.x - press.x) > 4 || Math.abs(event.y - press.y) > 4);
    const isMultiClick = Boolean(press && press.clicks >= 2) || event.clicks >= 2;
    const allowCopyFallback = isDrag || isMultiClick;

    // 拖选轨迹可以当作选区矩形用：复制取词拿不到 UIA 矩形时，
    // 用它来定位气泡，比"鼠标点"准确得多。
    const dragRect = isDrag
      ? {
          x: Math.min(press.x, event.x),
          y: Math.min(press.y, event.y),
          width: Math.abs(event.x - press.x),
          height: Math.abs(event.y - press.y)
        }
      : null;

    this.reading = true;
    try {
      const result = await this.readSelectionWithRetry();

      if (result.hasSelection) {
        this.failStreak = 0;
        // 带上鼠标物理坐标：UIA 偶尔拿不到矩形，用它兜底定位
        this.onSelection({ ...result, point: { x: event.x, y: event.y } });
        return;
      }

      // 只有"拖选/多击"才允许复制取词。
      // 单击任意界面都发 Ctrl+C 会干扰系统复制粘贴，也会打断 Snipaste 这类截图工具，
      // 所以把触发条件收紧到"用户确实做过选择动作"。
      if (result.reason === 'no-textpattern' && allowCopyFallback && this.copyFallbackEnabled()) {
        const copied = await this.uia.copy();
        const text = copied && copied.ok ? String(copied.text || '').trim() : '';

        if (text && text.length <= MAX_SELECTION_LENGTH) {
          this.failStreak = 0;
          this.logger.log(`[selection] 复制取词成功（${text.length} 字）`);
          this.onSelection({
            hasSelection: true,
            text,
            rect: dragRect,
            point: { x: event.x, y: event.y }
          });
          return;
        }

        this.handleFallbackFailure(copied);
        return;
      }

      if (result.reason === 'no-textpattern' && !allowCopyFallback) {
        this.logger.log('[selection] 该窗口不支持文本模式；本次不是拖选，跳过复制取词');
        return;
      }

      if (result.reason === 'no-textpattern') {
        this.failStreak += 1;
        this.logger.log(`[selection] 该窗口不暴露文本选区（连续第 ${this.failStreak} 次）`);
        if (this.failStreak === FAIL_HINT_THRESHOLD) {
          this.hintOnce(
            '划词没取到文字',
            '当前应用的界面没有向系统暴露文本选区，且复制取词已关闭。可以改用 Ctrl+Shift+T 或截屏翻译（Ctrl+Shift+S）。'
          );
        }
      } else if (result.reason !== 'empty') {
        this.failStreak = 0;
      }
      // 空选区（普通点击、双击空白）保持安静，不打扰用户
    } catch (err) {
      this.logger.warn('[selection] 读取选区失败：', err.message);
    } finally {
      this.reading = false;
    }
  }

  /** 每次运行只提示一次，避免反复弹通知 */
  hintOnce(title, body) {
    if (this.hintShown) return;
    this.hintShown = true;
    this.notify(title, body);
  }

  handleFallbackFailure(copied) {
    const reason = copied && copied.reason;

    if (reason === 'skip-process') {
      this.logger.log(`[selection] 跳过复制取词：${(copied && copied.process) || '终端类应用'}`);
      this.failStreak += 1;
      if (this.failStreak === FAIL_HINT_THRESHOLD) {
        this.hintOnce(
          '这个窗口没有取到文字',
          '终端类应用里发送 Ctrl+C 会打断正在运行的程序，所以不会自动复制取词。可以改用 Ctrl+Shift+T，或对这块区域用截屏翻译。'
        );
      }
      return;
    }

    if (copied && copied.restored === false) {
      this.logger.warn('[selection] 复制取词后未能恢复剪贴板');
    }

    this.logger.log(`[selection] 复制取词未成功：${reason || 'unknown'}`);
    this.failStreak += 1;
    if (this.failStreak === FAIL_HINT_THRESHOLD) {
      this.hintOnce(
        '划词没取到文字',
        '这个应用既没有向系统暴露选区，也无法通过复制取词。可以对这块区域用截屏翻译（Ctrl+Shift+S）。'
      );
    }
  }

  async readSelectionWithRetry() {
    let result = await this.readSelection();
    // Chromium 的 UIA 支持是惰性启用的：第一次查询经常拿不到 TextPattern。
    if (!result.hasSelection && NEEDS_RETRY.has(result.reason)) {
      await delay(RETRY_DELAY_MS);
      result = await this.readSelection();
    }
    return result;
  }

  readSelection() {
    return this.uia
      .read()
      .then(raw => normalizeUiaResult(raw, { maxLength: MAX_SELECTION_LENGTH }));
  }

  /** 快捷键路径：手动查一次当前选区（同样带复制降级） */
  async readNow() {
    if (this.reading) return { hasSelection: false, reason: 'busy' };
    this.reading = true;
    try {
      const result = await this.readSelectionWithRetry();
      if (result.hasSelection) return result;

      if (result.reason === 'no-textpattern' && this.copyFallbackEnabled()) {
        const copied = await this.uia.copy();
        const text = copied && copied.ok ? String(copied.text || '').trim() : '';
        if (text && text.length <= MAX_SELECTION_LENGTH) {
          return { hasSelection: true, text, rect: null };
        }
        return { hasSelection: false, reason: (copied && copied.reason) || 'copy-failed' };
      }

      return result;
    } finally {
      this.reading = false;
    }
  }
}

module.exports = { SelectionWatcher, MAX_SELECTION_LENGTH };
