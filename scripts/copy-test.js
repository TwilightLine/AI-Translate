'use strict';

/**
 * 复制取词（兼容模式）端到端验证：
 * 打开窗口 → 选中文字 → 直接发 COPY 命令，确认能通过 Ctrl+C + 剪贴板拿到文本，
 * 并且原剪贴板被恢复。
 */

const path = require('path');
const { app, BrowserWindow, clipboard } = require('electron');

const ROOT = path.join(__dirname, '..');
const { UiaHost } = require(path.join(ROOT, 'src', 'main', 'features', 'uia.js'));

const log = (...args) => console.log('[copy-test]', ...args);

app.on('window-all-closed', event => event.preventDefault());

app.whenReady().then(async () => {
  clipboard.writeText('原始剪贴板内容-CLIPBOARD-SENTINEL');

  const win = new BrowserWindow({ width: 760, height: 420, show: true, title: 'copy fallback test' });
  const html =
    '<html><body style="font-size:22px;font-family:Segoe UI">Copy fallback test 复制取词测试文本</body></html>';
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  win.setAlwaysOnTop(true);
  win.show();
  win.focus();
  win.webContents.focus();
  await new Promise(r => setTimeout(r, 900));

  const selected = await win.webContents.executeJavaScript(`
    window.focus();
    const sel = window.getSelection();
    sel.selectAllChildren(document.body);
    sel.toString()
  `);
  log('页面内选区:', JSON.stringify(String(selected).slice(0, 40)));
  await new Promise(r => setTimeout(r, 400));

  const host = new UiaHost({ scriptPath: path.join(ROOT, 'src', 'main', 'features', 'uia-host.ps1') });

  const t1 = Date.now();
  const read = await host.read();
  log('READ:', JSON.stringify(read), `${Date.now() - t1}ms`);

  const t2 = Date.now();
  const copied = await host.copy();
  log('COPY:', JSON.stringify(copied), `${Date.now() - t2}ms`);

  await new Promise(r => setTimeout(r, 200));
  const after = clipboard.readText();
  log('剪贴板已恢复:', after === '原始剪贴板内容-CLIPBOARD-SENTINEL', JSON.stringify(after.slice(0, 40)));

  host.stop();
  app.exit(0);
});
