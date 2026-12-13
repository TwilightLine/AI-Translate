'use strict';

/**
 * 主进程入口：只做装配与生命周期，不含业务逻辑。
 *
 * 各层职责：
 *   core/    配置、缓存、接口客户端、翻译门面、提示词
 *   features/ 取词(UIA)、截屏、截屏流程
 *   ui/      窗口池、坐标换算、气泡状态机
 *   server   可选的本地转发服务（默认关闭）
 */

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, screen, shell, dialog } = require('electron');

const { initConfig } = require('./core/config');
const { TranslationCache } = require('./core/cache');
const { Translator } = require('./core/translator');
const { WindowPool } = require('./ui/windows');
const { BubbleFlow } = require('./ui/bubble-flow');
const { toDipPoint, toDipRect } = require('./ui/coord');
const { UiaHost } = require('./features/uia');
const { SelectionWatcher } = require('./features/selection');
const { CaptureFlow } = require('./features/capture-flow');
const { LocalServer } = require('./server');
const { TrayController, notify: showNotification } = require('./tray');
const { registerShortcuts, unregisterShortcuts } = require('./shortcuts');
const { registerIpc } = require('./ipc');
const { Logger, installConsoleBridge } = require('./core/logger');

const rendererDir = path.join(__dirname, '..', 'renderer');
const preloadPath = path.join(__dirname, 'preload.js');

// 托盘常驻类应用不应该因为一次未捕获异常就整体崩溃（Electron 默认会弹
// "A JavaScript error occurred in the main process" 并中断运行）。
// 这里统一记录到日志，保证划词/截屏继续可用。
process.on('uncaughtException', err => {
  console.error('[main] 未捕获异常:', (err && err.stack) || err);
});
process.on('unhandledRejection', reason => {
  console.error('[main] 未处理的 Promise 拒绝:', reason);
});

const state = {
  config: null,
  cache: null,
  translator: null,
  windows: null,
  uia: null,
  watcher: null,
  bubbleFlow: null,
  captureFlow: null,
  server: null,
  tray: null,
  settingsWindow: null,
  shortcutFailures: [],
  serverStatus: null,
  logFile: null,
  booted: false
};

/* ---------------- 路径 ---------------- */

function resolveExtensionDir() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'extension') : '',
    path.join(__dirname, '..', '..', 'extension')
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
    } catch (_) {
      /* 继续找 */
    }
  }
  return candidates[candidates.length - 1];
}

function resolveLicensePath() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'THIRD-PARTY-NOTICES.md') : '',
    path.join(__dirname, '..', '..', 'THIRD-PARTY-NOTICES.md')
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return file;
    } catch (_) {
      /* 继续找 */
    }
  }
  return candidates[candidates.length - 1];
}

/**
 * 取词脚本必须是真实文件。
 * 打包后 asar 里的路径 Electron 能读，但 PowerShell 打不开，
 * 所以在 electron-builder.yml 里把它放到 extraResources，这里优先取那个位置。
 */
function resolveUiaScript() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'uia-host.ps1') : '',
    path.join(__dirname, 'features', 'uia-host.ps1')
  ].filter(Boolean);

  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) return file;
    } catch (_) {
      /* 继续找 */
    }
  }
  return candidates[candidates.length - 1];
}

/* ---------------- 窗口 ---------------- */

function showSettings(tab) {
  if (state.settingsWindow && !state.settingsWindow.isDestroyed()) {
    state.settingsWindow.show();
    state.settingsWindow.focus();
    if (tab) state.settingsWindow.webContents.send('settings:tab', tab);
    return state.settingsWindow;
  }

  const win = new BrowserWindow({
    width: 860,
    height: 680,
    minWidth: 760,
    minHeight: 560,
    title: 'AI Translate 设置',
    autoHideMenuBar: true,
    backgroundColor: '#1b1d21',
    show: false,
    webPreferences: state.windows.webPreferences()
  });

  state.windows.harden(win);
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (state.settingsWindow === win) state.settingsWindow = null;
  });

  win.loadFile(path.join(rendererDir, 'settings.html'), { query: tab ? { tab } : {} });
  state.settingsWindow = win;
  return win;
}

function isOwnWindowPoint(dip) {
  if (!dip) return false;
  for (const name of ['bubble', 'marker', 'panel']) {
    const win = state.windows.get(name);
    if (!win || !win.isVisible()) continue;
    const bounds = win.getBounds();
    const margin = 6;
    if (
      dip.x >= bounds.x - margin &&
      dip.x <= bounds.x + bounds.width + margin &&
      dip.y >= bounds.y - margin &&
      dip.y <= bounds.y + bounds.height + margin
    ) {
      return true;
    }
  }
  return false;
}

/* ---------------- 动作 ---------------- */

async function translateCurrentSelection() {
  const result = await state.watcher.readNow();
  if (!result.hasSelection) {
    const detail = result.reason === 'too-long'
      ? '选中的内容超过 2000 字，请缩短后再试。'
      : '请先在任意应用中选中一段文字，再按 Ctrl+Shift+T。';
    dialog.showMessageBox({ type: 'info', message: '没有读取到选中文字', detail });
    return;
  }

  const cursorDip = screen.getCursorScreenPoint();
  const cursorPhysical = typeof screen.dipToScreenPoint === 'function'
    ? screen.dipToScreenPoint(cursorDip)
    : cursorDip;

  await state.bubbleFlow.handleSelection({
    text: result.text,
    rect: result.rect,
    point: cursorPhysical
  });
}

function buildActions(paths) {
  return {
    openSettings: tab => showSettings(tab),
    toggleSelection: () => {
      state.config.set({ selectionEnabled: !state.config.get('selectionEnabled') });
      state.watcher.setEnabled(state.config.get('selectionEnabled'));
    },
    toggleScreenshot: () => {
      state.config.set({ screenshotEnabled: !state.config.get('screenshotEnabled') });
    },
    startCapture: async () => {
      const result = await state.captureFlow.start();
      if (result && result.started === false) {
        const reasons = {
          busy: '已经在框选中，请先完成框选或按 Esc 取消',
          disabled: '截屏翻译已在「设置 → 翻译设置」里关闭',
          'no-display': '没有检测到显示器',
          'overlay-failed': '无法创建框选层，请重试'
        };
        showNotification('截屏翻译未启动', reasons[result.reason] || String(result.reason));
        console.warn('[main] 截屏翻译未启动:', result.reason);
      }
    },
    translateSelection: () => translateCurrentSelection(),
    openExtensionDir: () => shell.openPath(paths.extensionDir),
    openInstallGuide: () => shell.openPath(paths.installGuide),
    openLicense: () => shell.openPath(paths.license),
    openLog: () => {
      if (state.logFile) shell.openPath(state.logFile);
    },
    notify: (title, body) => showNotification(title, body),
    clearCache: () => state.cache.clear(),
    quit: () => app.quit(),
    getServerStatus: () => state.serverStatus || { running: false, port: null }
  };
}

/* ---------------- 启动 ---------------- */

async function bootstrap() {
  // 先装日志：后续任何一步失败都能在 userData/logs/main.log 里看到原因
  const logger = new Logger({ dir: path.join(app.getPath('userData'), 'logs') });
  installConsoleBridge(logger);
  state.logFile = logger.filePath;
  console.log('[main] 启动', `v${app.getVersion()}`, `electron ${process.versions.electron}`, `userData=${app.getPath('userData')}`);

  const extensionDir = resolveExtensionDir();
  console.log('[main] 插件目录:', extensionDir);
  const sharedDir = path.join(extensionDir, 'shared');
  const paths = {
    extensionDir,
    installGuide: path.join(extensionDir, 'INSTALL.txt'),
    license: resolveLicensePath()
  };

  const config = initConfig({ dir: app.getPath('userData'), sharedDir });
  await config.prepare();
  const cache = new TranslationCache({
    filePath: path.join(app.getPath('userData'), 'translation-cache.json'),
    ttlMs: Math.max(0, config.get('cacheTtlHours')) * 3600 * 1000
  });

  const translator = new Translator({ config, cache, sharedDir });
  const windows = new WindowPool({ preloadPath, rendererDir });
  const uia = new UiaHost({ scriptPath: resolveUiaScript() });

  state.config = config;
  state.cache = cache;
  state.translator = translator;
  state.windows = windows;
  state.uia = uia;

  const bubbleFlow = new BubbleFlow({
    windows,
    translator,
    config,
    coord: { toDipPoint, toDipRect }
  });

  const captureFlow = new CaptureFlow({ windows, translator, config });

  const server = new LocalServer({ config, translator });
  const watcher = new SelectionWatcher({
    uia,
    toDip: toDipPoint,
    isOwnWindowPoint,
    onSelection: selection => bubbleFlow.handleSelection(selection),
    onClear: reason => bubbleFlow.handleClear(reason),
    notify: (title, body) => showNotification(title, body),
    getCopyFallback: () => state.config.get('copyFallbackEnabled')
  });

  Object.assign(state, { bubbleFlow, captureFlow, server, watcher });
  state.serverStatus = server.status();

  const actions = buildActions(paths);

  registerIpc({
    config,
    cache,
    translator,
    windows,
    bubbleFlow,
    captureFlow,
    server,
    watcher,
    paths,
    actions,
    state
  });

  state.tray = new TrayController({
    config,
    iconPath: path.join(__dirname, '..', '..', 'build', 'tray.png'),
    actions
  });
  state.tray.create();

  state.shortcutFailures = registerShortcuts({ actions });

  const serverResult = await server.start();
  state.serverStatus = server.status();
  if (serverResult.error) {
    console.warn('[main] 本地转发服务未启动：', serverResult.error);
  }

  watcher.start();

  // 预热取词服务：启动时就验证，失败立刻告诉用户。
  // 否则用户只会看到"划词没反应"，而没有任何线索。
  const warmup = await uia.read();
  if (!uia.available || !uia.ready) {
    const detail = uia.lastError || uia.disabledReason || '未知原因';
    console.error('[main] 取词服务未就绪:', detail, uia.status);
    showNotification('取词服务未就绪', `划词将无法取到文字：${detail}。可在设置 → 关于里查看日志。`);
  } else {
    console.log('[main] 取词服务已就绪，示例查询:', warmup.reason || warmup.ok);
  }

  if (!config.get('privacyAccepted')) showSettings('privacy');

  if (config.warnings.length) {
    console.warn('[main] 配置告警：', config.warnings.join('；'));
  }

  state.booted = true;
  console.log('[main] AI Translate 已就绪');
}

/* ---------------- 生命周期 ---------------- */

app.setAppUserModelId('com.aiparallel.translate');

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  // 拿不到单实例锁通常意味着"上一个进程没退干净"（尤其是从 1.0 升级上来时）。
  // 静默 quit 会让用户以为软件完全没反应，这里必须明确告诉他。
  app.whenReady().then(async () => {
    try {
      await dialog.showMessageBox({
        type: 'info',
        title: 'AI Translate 已在运行',
        message: '检测到已有实例正在运行，本次启动已退出。',
        detail:
          '如果托盘中看不到图标，很可能是旧版本进程残留。请打开任务管理器，结束所有 "AI Translate" 与 "electron" 进程后重新启动。'
      });
    } catch (_) {
      /* 忽略 */
    }
    app.quit();
  });
} else {
  app.on('second-instance', () => {
    if (state.booted) showSettings();
  });

  app.whenReady().then(async () => {
    try {
      await bootstrap();
    } catch (err) {
      console.error('[main] 启动失败:', err);
      dialog.showErrorBox('AI Translate 启动失败', err && err.stack ? err.stack : String(err));
      app.quit();
    }
  });

  app.on('window-all-closed', event => {
    // 托盘常驻：窗口全关不退出
    event.preventDefault();
  });

  app.on('before-quit', () => {
    try {
      state.watcher && state.watcher.stop();
      state.uia && state.uia.stop();
      state.server && state.server.stop();
      state.cache && state.cache.clear();
      state.tray && state.tray.destroy();
      state.windows && state.windows.destroyAll();
      unregisterShortcuts();
    } catch (err) {
      console.error('[main] 退出清理异常:', err.message);
    }
  });
}
