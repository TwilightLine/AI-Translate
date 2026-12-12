'use strict';

/**
 * 托盘。
 *
 * 旧实现每次切换划词开关都调用 createTray()，函数里又 new Tray() 且再注册一个 onChange 监听，
 * 旧 Tray 不销毁、监听器不断累积。这里 Tray 只创建一次，切换状态只重建菜单。
 */

const { Tray, Menu, nativeImage, Notification } = require('electron');

/** 轻量系统通知，用于把"没反应"变成"有反馈" */
function notify(title, body) {
  try {
    if (!Notification.isSupported()) return false;
    new Notification({ title, body, silent: false }).show();
    return true;
  } catch (_) {
    return false;
  }
}

class TrayController {
  constructor({ config, iconPath, actions, logger = console }) {
    this.config = config;
    this.iconPath = iconPath;
    this.actions = actions;
    this.logger = logger;
    this.tray = null;
    this.unsubscribe = null;
  }

  create() {
    let icon = nativeImage.createFromPath(this.iconPath);
    if (icon.isEmpty()) icon = nativeImage.createEmpty();

    this.tray = new Tray(icon);
    this.tray.setToolTip('AI Translate · 划词 / 截屏 / 网页翻译');
    this.tray.on('click', () => this.actions.openSettings());
    this.refresh();

    this.unsubscribe = this.config.onChange(() => this.refresh());
    return this.tray;
  }

  buildMenu() {
    const config = this.config;
    const selectionOn = config.get('selectionEnabled');
    const screenshotOn = config.get('screenshotEnabled');
    const serverStatus = this.actions.getServerStatus();

    return Menu.buildFromTemplate([
      { label: '打开设置', click: () => this.actions.openSettings() },
      { type: 'separator' },
      {
        label: selectionOn ? '✓ 划词翻译' : '划词翻译（已关闭）',
        click: () => this.actions.toggleSelection()
      },
      {
        label: screenshotOn ? '✓ 截屏翻译' : '截屏翻译（已关闭）',
        click: () => this.actions.toggleScreenshot()
      },
      { type: 'separator' },
      { label: '截屏翻译  Ctrl+Shift+S', click: () => this.actions.startCapture() },
      { label: '取当前选区  Ctrl+Shift+T', click: () => this.actions.translateSelection() },
      { type: 'separator' },
      {
        label: serverStatus.running
          ? `本地转发服务：运行中（:${serverStatus.port}）`
          : '本地转发服务：未启用',
        enabled: false
      },
      { label: '浏览器插件目录', click: () => this.actions.openExtensionDir() },
      { label: '打开日志', click: () => this.actions.openLog() },
      { type: 'separator' },
      { label: '清除翻译缓存', click: () => this.actions.clearCache() },
      { label: '退出', click: () => this.actions.quit() }
    ]);
  }

  /** 只重建菜单，不重建 Tray，也不新增监听 */
  refresh() {
    if (!this.tray) return;
    this.tray.setContextMenu(this.buildMenu());
  }

  destroy() {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}

module.exports = { TrayController, notify };
