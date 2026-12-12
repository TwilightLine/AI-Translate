'use strict';

/**
 * 渲染层与主进程之间唯一的桥。
 *
 * 只暴露语义化动作，不暴露路径字符串或任意通道：渲染层拿不到 shell.openPath 这种能力，
 * 即使页面被注入也无法变成「执行任意本地程序」。
 */

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, handler) {
  const listener = (_event, payload) => {
    try {
      handler(payload);
    } catch (err) {
      console.error(`[bridge] ${channel} 处理失败:`, err);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

function readArg(prefix) {
  const found = process.argv.find(item => item.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

const overlayContext = (() => {
  const displayId = readArg('--overlay-display-id=');
  if (!displayId) return null;
  let origin = null;
  try {
    origin = JSON.parse(readArg('--overlay-origin=') || 'null');
  } catch (_) {
    origin = null;
  }
  return { displayId, origin };
})();

contextBridge.exposeInMainWorld('bridge', {
  config: {
    get: () => ipcRenderer.invoke('config:get'),
    set: patch => ipcRenderer.invoke('config:set', patch),
    test: payload => ipcRenderer.invoke('config:test', payload),
    onTab: handler => subscribe('settings:tab', handler)
  },

  app: {
    info: () => ipcRenderer.invoke('app:info'),
    openExtensionDir: () => ipcRenderer.invoke('app:open-extension-dir'),
    openInstallGuide: () => ipcRenderer.invoke('app:open-install-guide'),
    openLicense: () => ipcRenderer.invoke('app:open-license'),
    openLog: () => ipcRenderer.invoke('app:open-log'),
    openSettings: tab => ipcRenderer.invoke('app:open-settings', tab),
    testSelection: () => ipcRenderer.invoke('app:test-selection'),
    copyText: text => ipcRenderer.invoke('app:copy-text', text),
    clearCache: () => ipcRenderer.invoke('cache:clear')
  },

  bubble: {
    dismiss: () => ipcRenderer.invoke('bubble:dismiss'),
    togglePin: () => ipcRenderer.invoke('bubble:pin'),
    retranslate: () => ipcRenderer.invoke('bubble:retranslate'),
    resize: height => ipcRenderer.invoke('bubble:resize', height),
    copy: text => ipcRenderer.invoke('bubble:copy', text),
    beginDrag: point => ipcRenderer.invoke('bubble:drag-start', point),
    dragTo: point => ipcRenderer.invoke('bubble:drag-move', point),
    endDrag: () => ipcRenderer.invoke('bubble:drag-end'),
    onData: handler => subscribe('bubble:data', handler)
  },

  marker: {
    hover: () => ipcRenderer.invoke('marker:hover'),
    dismiss: () => ipcRenderer.invoke('marker:dismiss'),
    onState: handler => subscribe('marker:state', handler)
  },

  capture: {
    start: () => ipcRenderer.invoke('capture:start'),
    region: payload => ipcRenderer.invoke('capture:region', payload),
    cancel: () => ipcRenderer.invoke('capture:cancel'),
    context: () => overlayContext
  },

  panel: {
    copy: text => ipcRenderer.invoke('panel:copy', text),
    close: () => ipcRenderer.invoke('panel:close'),
    retranslate: () => ipcRenderer.invoke('panel:retranslate'),
    onData: handler => subscribe('panel:data', handler)
  },

  server: {
    status: () => ipcRenderer.invoke('server:status'),
    regenerateCode: () => ipcRenderer.invoke('server:regenerate-code'),
    restart: () => ipcRenderer.invoke('server:restart'),
    removePeer: clientId => ipcRenderer.invoke('peer:remove', clientId)
  }
});
