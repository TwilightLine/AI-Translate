'use strict';

/**
 * 诊断脚本：只读检查，不做业务操作。
 * 用法：electron scripts/diagnose.js
 */

const path = require('path');
const { app, globalShortcut, screen, BrowserWindow } = require('electron');

const ROOT = path.join(__dirname, '..');
const { WindowPool } = require(path.join(ROOT, 'src', 'main', 'ui', 'windows.js'));
const { UiaHost } = require(path.join(ROOT, 'src', 'main', 'features', 'uia.js'));

const log = (...args) => console.log('[diag]', ...args);

// 诊断过程中会反复开关窗口，必须阻止"窗口全关即退出"的默认行为
app.on('window-all-closed', event => event.preventDefault());

function loadPage(pool, file) {
  return new Promise(resolve => {
    const win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: pool.webPreferences() });
    const done = result => {
      log(`页面 ${file}: ${result}`);
      try {
        win.destroy();
      } catch (_) {
        /* 忽略 */
      }
      resolve(result);
    };

    win.webContents.on('did-fail-load', (_event, code, desc, url) => done(`加载失败 ${code} ${desc} ${url}`));
    win.webContents.on('did-finish-load', async () => {
      try {
        const info = await win.webContents.executeJavaScript(
          'JSON.stringify({ bridge: typeof window.bridge, keys: window.bridge ? Object.keys(window.bridge) : [] })'
        );
        done(`OK ${info}`);
      } catch (err) {
        done(`JS 执行失败 ${err.message}`);
      }
    });
    win.webContents.on('render-process-gone', (_event, details) => done(`渲染进程崩溃 ${details.reason}`));
    win.loadFile(path.join(ROOT, 'src', 'renderer', file));
    setTimeout(() => done('超时'), 6000);
  });
}

app.whenReady().then(async () => {
  log('electron', process.versions.electron, 'platform', process.platform);
  log(
    'displays',
    screen
      .getAllDisplays()
      .map(d => `${d.id} bounds=${d.bounds.width}x${d.bounds.height} scale=${d.scaleFactor} work=${d.workArea.width}x${d.workArea.height}`)
      .join(' | ')
  );

  for (const accelerator of ['CommandOrControl+Shift+S', 'CommandOrControl+Shift+T']) {
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, () => {});
    } catch (err) {
      log('快捷键', accelerator, '抛错', err.message);
      continue;
    }
    log('快捷键', accelerator, ok ? '注册成功' : '注册失败');
    if (ok) globalShortcut.unregister(accelerator);
  }
  globalShortcut.unregisterAll();

  const pool = new WindowPool({
    preloadPath: path.join(ROOT, 'src', 'main', 'preload.js'),
    rendererDir: path.join(ROOT, 'src', 'renderer')
  });

  for (const file of ['bubble.html', 'marker.html', 'capture.html', 'panel.html', 'settings.html']) {
    await loadPage(pool, file);
  }

  log('--- 遮罩窗口 ---');
  const display = screen.getPrimaryDisplay();
  const overlay = pool.createOverlay(display);
  let ready = false;
  overlay.once('ready-to-show', () => {
    ready = true;
    log('遮罩 ready-to-show 触发');
    overlay.show();
  });
  overlay.webContents.on('did-fail-load', (_e, code, desc) => log('遮罩加载失败', code, desc));

  await new Promise(resolve => setTimeout(resolve, 2500));
  log('遮罩状态 ready=' + ready, 'visible=' + overlay.isVisible(), 'bounds=' + JSON.stringify(overlay.getBounds()));

  log('--- 气泡与圆点显示 ---');
  await pool.whenReady('marker');
  pool.setPosition('marker', 120, 120);
  await pool.showInactive('marker');
  const marker = pool.get('marker');
  log('marker visible=' + (marker ? marker.isVisible() : 'null'), 'bounds=' + (marker ? JSON.stringify(marker.getBounds()) : '-'));

  await pool.whenReady('bubble');
  pool.setSize('bubble', 420, 190);
  pool.setPosition('bubble', 160, 160);
  await pool.showInactive('bubble');
  const bubble = pool.get('bubble');
  log('bubble visible=' + (bubble ? bubble.isVisible() : 'null'), 'bounds=' + (bubble ? JSON.stringify(bubble.getBounds()) : '-'));

  // 尺寸语义必须是内容区：内容区与请求值一致，renderer 上报的高度才不会反复触发放大
  if (bubble) {
    pool.setSize('bubble', 420, 240);
    const content = bubble.getContentSize();
    log('setSize(420,240) 后 contentSize=' + JSON.stringify(content), content[0] === 420 && content[1] === 240 ? '一致' : '不一致');
  }

  log('--- UIA ---');
  const uia = new UiaHost({ scriptPath: path.join(ROOT, 'src', 'main', 'features', 'uia-host.ps1') });
  const started = Date.now();
  const uiaResult = await uia.read();
  log('UIA 结果', JSON.stringify(uiaResult), `${Date.now() - started}ms`);
  uia.stop();

  try {
    overlay.destroy();
  } catch (_) {
    /* 忽略 */
  }
  log('--- 结束 ---');
  app.exit(0);
});
