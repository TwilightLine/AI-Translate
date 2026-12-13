'use strict';

/**
 * IPC 路由。
 *
 * 原则：
 * - 所有通道集中在这里，渲染层没有任何「万能通道」（旧实现暴露了可传任意路径的 openPath，
 *   一旦渲染层被注入就等于任意程序执行）；
 * - 参数在边界处做类型与长度校验，不把未校验的数据往下传；
 * - 需要打开文件/目录时只接受白名单里的语义化动作，不接受路径字符串。
 */

const { ipcMain, clipboard, app } = require('electron');
const { streamChat } = require('./core/provider');

const MAX_COPY_LENGTH = 200000;

function asString(value, maxLength = 20000) {
  return String(value == null ? '' : value).slice(0, maxLength);
}

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function registerIpc(ctx) {
  const { config, cache, translator, windows, bubbleFlow, captureFlow, server, watcher, paths, actions, state } = ctx;

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (event, payload) => fn(payload, event));
  };

  /* ---------------- 配置 ---------------- */

  handle('config:get', () => config.getAll());

  handle('config:set', async patch => {
    const before = {
      port: config.get('localPort'),
      serverEnabled: config.get('localServerEnabled'),
      selectionEnabled: config.get('selectionEnabled')
    };

    const result = config.set(patch || {});
    if (!result.ok) return result;
    await config.secretQueue;
    if (config.sessionOnly && patch?.apiKey) {
      result.ok = false;
      result.errors = ['系统加密失败，密钥仅本次运行有效，未保存到磁盘。'];
    }

    if (before.serverEnabled !== config.get('localServerEnabled') || before.port !== config.get('localPort')) {
      await server.restart();
    }
    if (before.selectionEnabled !== config.get('selectionEnabled')) {
      watcher.setEnabled(config.get('selectionEnabled'));
    }

    state.serverStatus = server.status();
    return { ...result, server: state.serverStatus };
  });

  handle('config:test', async payload => {
    const data = payload || {};
    const baseUrl = asString(data.apiBaseUrl, 300).trim();
    const apiKey = asString(data.apiKey, 4096).trim();
    const model = asString(data.textModel, 120).trim();
    if (!baseUrl || !apiKey || !model) return { ok: false, error: '请先填写接口地址、API Key 和模型名' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      let output = '';
      for await (const delta of streamChat({
        baseUrl,
        apiKey,
        model,
        temperature: 0,
        messages: [{ role: 'user', content: 'Reply with exactly one word: OK' }],
        signal: controller.signal
      })) {
        output += delta;
      }
      return { ok: true, sample: output.trim().slice(0, 80) };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        console.warn('[ipc] 连接测试超时:', baseUrl, model);
        return { ok: false, error: '连接超时（30 秒内没有响应）' };
      }
      // 记下足够定位的信息，但不落盘 Key
      console.warn('[ipc] 连接测试失败:', {
        baseUrl,
        model,
        keyLength: apiKey.length,
        message: err && err.message,
        hint: err && err.hint,
        detail: String((err && err.detail) || '').slice(0, 200)
      });
      return { ok: false, error: (err && err.userMessage) || (err && err.message) || '连接失败' };
    } finally {
      clearTimeout(timer);
    }
  });

  /* ---------------- 应用信息 ---------------- */

  handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    extensionDir: paths.extensionDir,
    installGuide: paths.installGuide,
    logFile: state.logFile,
    platform: process.platform,
    selection: watcher.status,
    shortcuts: state.shortcutFailures,
    server: server.status(),
    cacheSize: cache.size,
    bubble: bubbleFlow.status()
  }));

  handle('app:open-log', () => actions.openLog());

  /** 取词自检：用户先在任意应用里选中文字，再点这个按钮 */
  handle('app:test-selection', async () => {
    const result = await watcher.readNow();
    return {
      hasSelection: Boolean(result.hasSelection),
      preview: result.hasSelection ? result.text.slice(0, 80) : '',
      length: result.hasSelection ? result.text.length : 0,
      rect: result.rect || null,
      reason: result.reason || ''
    };
  });

  handle('app:open-extension-dir', () => actions.openExtensionDir());
  handle('app:open-install-guide', () => actions.openInstallGuide());
  handle('app:open-license', () => actions.openLicense());
  handle('app:copy-text', text => {
    const content = asString(text, MAX_COPY_LENGTH);
    if (content) clipboard.writeText(content);
    return true;
  });
  handle('app:open-settings', tab => actions.openSettings(asString(tab, 32)));
  handle('cache:clear', () => {
    cache.clear();
    return { ok: true, size: cache.size };
  });

  /* ---------------- 气泡 ---------------- */

  handle('bubble:dismiss', () => {
    bubbleFlow.dismiss();
    return true;
  });

  handle('bubble:pin', () => bubbleFlow.togglePin());

  handle('bubble:retranslate', () => {
    bubbleFlow.retranslate();
    return true;
  });

  handle('bubble:resize', height => {
    const value = asNumber(height);
    if (value) bubbleFlow.resizeBubble(value);
    return true;
  });

  handle('bubble:copy', text => {
    const content = asString(text, MAX_COPY_LENGTH);
    if (content) clipboard.writeText(content);
    return true;
  });

  let dragState = null;

  handle('bubble:drag-start', point => {
    const win = windows.get('bubble');
    if (!win || !point) return false;
    const [x, y] = win.getPosition();
    dragState = {
      winX: x,
      winY: y,
      pointerX: asNumber(point.screenX),
      pointerY: asNumber(point.screenY)
    };
    if (dragState.pointerX === null || dragState.pointerY === null) {
      dragState = null;
      return false;
    }
    // 手动拖动后停止自动跟随选区
    bubbleFlow.markManualPosition();
    bubbleFlow.setDragging(true);
    return true;
  });

  handle('bubble:drag-move', point => {
    if (!dragState || !point) return false;
    const x = asNumber(point.screenX);
    const y = asNumber(point.screenY);
    if (x === null || y === null) return false;
    windows.setPosition('bubble', dragState.winX + (x - dragState.pointerX), dragState.winY + (y - dragState.pointerY));
    return true;
  });

  handle('bubble:drag-end', () => {
    dragState = null;
    bubbleFlow.setDragging(false);
    return true;
  });

  /* ---------------- 圆点 ---------------- */

  handle('marker:hover', () => bubbleFlow.hoverMarker());
  handle('marker:dismiss', () => {
    bubbleFlow.handleClear('marker-dismiss');
    return true;
  });

  /* ---------------- 截屏 ---------------- */

  handle('capture:start', () => captureFlow.start());
  handle('capture:region', payload => captureFlow.handleRegion(payload || {}));
  handle('capture:cancel', () => {
    captureFlow.cancel();
    return true;
  });

  /* ---------------- 结果面板 ---------------- */

  handle('panel:copy', text => {
    const content = asString(text, MAX_COPY_LENGTH);
    if (content) clipboard.writeText(content);
    return true;
  });
  handle('panel:close', () => {
    captureFlow.closePanel();
    return true;
  });
  handle('panel:retranslate', () => {
    captureFlow.retryLast();
    return true;
  });

  /* ---------------- 本地服务 / 配对 ---------------- */

  handle('server:status', () => server.status());
  handle('server:regenerate-code', () => {
    const issued = config.issuePairingCode();
    state.serverStatus = server.status();
    return issued;
  });
  handle('server:restart', async () => {
    await server.restart();
    state.serverStatus = server.status();
    return state.serverStatus;
  });
  handle('peer:remove', clientId => {
    config.removePeer(asString(clientId, 128));
    state.serverStatus = server.status();
    return state.serverStatus;
  });

  return { handle };
}

module.exports = { registerIpc };
