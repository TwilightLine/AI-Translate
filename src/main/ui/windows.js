'use strict';

/**
 * 窗口池。
 *
 * 旧实现每次关闭气泡都用 close() 销毁窗口，下次 hover 再 new BrowserWindow + loadFile，
 * 代价是 50~200ms 的创建开销和肉眼可见的闪烁。这里改成「创建一次、hide/show 复用」，
 * 只有应用退出时才真正销毁。
 *
 * 统一 webPreferences：nodeIntegration 关闭、contextIsolation 开启、sandbox 开启，
 * 渲染层只能通过 preload 暴露的白名单 API 与主进程通信。
 */

const path = require('path');
const { BrowserWindow } = require('electron');

const TRANSPARENT_WINDOW = {
  frame: false,
  transparent: true,
  backgroundColor: '#00000000',
  skipTaskbar: true,
  resizable: false,
  maximizable: false,
  minimizable: false,
  fullscreenable: false,
  hasShadow: false,
  show: false,
  // width/height 按内容区计算：否则 Windows 会给无边框窗口加上约 6x10 的不可见边框，
  // 导致 28x28 的圆点窗口实际是 34x38，圆点视觉位置偏移。
  useContentSize: true
};

const WINDOW_DEFS = {
  bubble: {
    width: 420,
    height: 190,
    alwaysOnTop: true,
    focusable: false,
    file: 'bubble.html'
  },
  marker: {
    width: 28,
    height: 28,
    alwaysOnTop: true,
    focusable: false,
    file: 'marker.html'
  },
  panel: {
    width: 480,
    height: 640,
    minWidth: 360,
    minHeight: 360,
    alwaysOnTop: false,
    focusable: true,
    file: 'panel.html'
  }
};

class WindowPool {
  constructor({ preloadPath, rendererDir, logger = console }) {
    this.preloadPath = preloadPath;
    this.rendererDir = rendererDir;
    this.logger = logger;
    this.windows = new Map();
  }

  webPreferences(extra = {}) {
    return {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
      preload: this.preloadPath,
      ...extra
    };
  }

  /**
   * @param {'bubble'|'marker'|'panel'} name
   * @param {object} [overrides] 允许覆盖几何参数（例如 panel 的初始位置）
   */
  ensure(name, overrides = {}) {
    const existing = this.windows.get(name);
    if (existing && !existing.isDestroyed()) return existing;

    const def = WINDOW_DEFS[name];
    if (!def) throw new Error(`未知窗口类型 ${name}`);

    const win = new BrowserWindow({
      ...TRANSPARENT_WINDOW,
      width: overrides.width || def.width,
      height: overrides.height || def.height,
      minWidth: def.minWidth,
      minHeight: def.minHeight,
      alwaysOnTop: Boolean(def.alwaysOnTop),
      focusable: def.focusable,
      webPreferences: this.webPreferences(overrides.webPreferences)
    });

    if (name === 'bubble' || name === 'marker') {
      // screen-saver 级别：保证浮在任务栏与全屏应用之上
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }

    win.__ready = false;
    win.once('ready-to-show', () => {
      win.__ready = true;
    });
    win.on('closed', () => {
      if (this.windows.get(name) === win) this.windows.delete(name);
    });

    this.harden(win);
    win.loadFile(path.join(this.rendererDir, def.file));
    this.windows.set(name, win);
    return win;
  }

  /** 渲染层只允许加载本地文件：禁止开新窗口、禁止导航到外部页面 */
  harden(win) {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('will-attach-webview', event => event.preventDefault());
  }

  get(name) {
    const win = this.windows.get(name);
    return win && !win.isDestroyed() ? win : null;
  }

  async whenReady(name) {
    const win = this.ensure(name);
    if (win.__ready) return win;
    if (!win.webContents.isLoadingMainFrame()) {
      win.__ready = true;
      return win;
    }
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 2000);
      win.once('ready-to-show', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    win.__ready = true;
    return win;
  }

  async showInactive(name) {
    const win = await this.whenReady(name);
    if (!win.isVisible()) win.showInactive();
    return win;
  }

  async show(name) {
    const win = await this.whenReady(name);
    win.show();
    if (WINDOW_DEFS[name].focusable) win.focus();
    return win;
  }

  hide(name) {
    const win = this.get(name);
    if (win && win.isVisible()) win.hide();
  }

  send(name, channel, payload) {
    const win = this.get(name);
    if (!win) return false;
    if (win.webContents.isDestroyed()) return false;
    win.webContents.send(channel, payload);
    return true;
  }

  setPosition(name, x, y) {
    const win = this.get(name);
    if (!win) return;
    const [currentX, currentY] = win.getPosition();
    const nextX = Math.round(x);
    const nextY = Math.round(y);
    if (currentX === nextX && currentY === nextY) return;
    win.setPosition(nextX, nextY);
  }

  setSize(name, width, height) {
    const win = this.get(name);
    if (!win) return;
    // 窗口用 useContentSize 创建，尺寸语义统一为「内容区」。
    // 混用 setSize（窗口边界）会让内容区永远比请求值小 6x10，
    // renderer 再按内容高度上报 → 窗口继续变大，表现为「越拖越大」。
    const [currentWidth, currentHeight] = win.getContentSize();
    const nextWidth = Math.round(width);
    const nextHeight = Math.round(height);
    if (currentWidth === nextWidth && currentHeight === nextHeight) return;
    win.setContentSize(nextWidth, nextHeight);
  }

  /** 截屏遮罩：每块显示器一个，用完即销毁（低频操作，不需要池化） */
  createOverlay(display, bounds) {
    const win = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      show: false,
      webPreferences: this.webPreferences({
        additionalArguments: [
          `--overlay-display-id=${display.id}`,
          `--overlay-origin=${JSON.stringify({ x: display.bounds.x, y: display.bounds.y, width: display.bounds.width, height: display.bounds.height })}`
        ]
      })
    });

    win.setAlwaysOnTop(true, 'screen-saver');
    win.setBounds(bounds || display.bounds);
    this.harden(win);
    win.loadFile(path.join(this.rendererDir, 'capture.html'));
    return win;
  }

  destroyAll() {
    for (const win of this.windows.values()) {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch (_) {
        /* 忽略 */
      }
    }
    this.windows.clear();
  }
}

module.exports = { WindowPool, WINDOW_DEFS };
