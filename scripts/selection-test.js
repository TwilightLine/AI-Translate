'use strict';

/**
 * 取词链路端到端验证：
 * 打开一个自带文字的窗口 → 选中文字 → 让 UIA 宿主去读。
 * 用来确认"系统能不能真的读到选区"，而不只是"脚本能启动"。
 */

const path = require('path');
const { app, BrowserWindow } = require('electron');

const ROOT = path.join(__dirname, '..');
const { UiaHost } = require(path.join(ROOT, 'src', 'main', 'features', 'uia.js'));

const log = (...args) => console.log('[sel-test]', ...args);

app.on('window-all-closed', event => event.preventDefault());

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 720, height: 420, show: true, title: 'selection test' });
  const html = '<html><body style="font-size:22px;font-family:Segoe UI">Hello UIA selection test 你好世界 这是一段测试文本</body></html>';
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  win.show();
  win.focus();
  win.webContents.focus();
  await new Promise(r => setTimeout(r, 700));

  await win.webContents.executeJavaScript(
    'window.getSelection().selectAllChildren(document.body); String(window.getSelection())'
  );
  await new Promise(r => setTimeout(r, 400));

  const uia = new UiaHost({ scriptPath: path.join(ROOT, 'src', 'main', 'features', 'uia-host.ps1') });
  const started = Date.now();
  const result = await uia.read();
  log('第一次读取', JSON.stringify(result), `${Date.now() - started}ms`);

  if (!result.ok || result.empty) {
    await new Promise(r => setTimeout(r, 300));
    const second = await uia.read();
    log('第二次读取', JSON.stringify(second));
  }

  uia.stop();
  app.exit(0);
});
