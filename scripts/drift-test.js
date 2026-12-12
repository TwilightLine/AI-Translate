'use strict';

/**
 * 验证：连续 setContentSize 是否会让窗口宽度漂移（导致内容重新换行、高度抖动）。
 */

const path = require('path');
const { app } = require('electron');

const ROOT = path.join(__dirname, '..');
const { WindowPool } = require(path.join(ROOT, 'src', 'main', 'ui', 'windows.js'));

const log = (...args) => console.log('[drift-test]', ...args);

app.on('window-all-closed', event => event.preventDefault());

app.whenReady().then(async () => {
  const pool = new WindowPool({
    preloadPath: path.join(ROOT, 'src', 'main', 'preload.js'),
    rendererDir: path.join(ROOT, 'src', 'renderer')
  });

  const win = pool.ensure('bubble');
  await new Promise(r => setTimeout(r, 800));

  log('初始 bounds:', JSON.stringify(win.getBounds()), 'contentBounds:', JSON.stringify(win.getContentBounds()));

  const drifts = [];
  for (let i = 0; i < 40; i += 1) {
    const height = 200 + (i % 3) * 40;
    pool.setSize('bubble', 420, height);
    const [w, h] = win.getContentSize();
    if (w !== 420) drifts.push({ step: i, requestedHeight: height, actual: `${w}x${h}` });
  }
  log('40 次 setContentSize 后宽度漂移次数:', drifts.length);
  if (drifts.length) log('前 5 次漂移:', JSON.stringify(drifts.slice(0, 5)));

  // 换一种方式：每次都显式 setBounds（同时给 x/y/width/height）
  const win2 = pool.ensure('marker');
  await new Promise(r => setTimeout(r, 500));
  const drifts2 = [];
  for (let i = 0; i < 40; i += 1) {
    const height = 200 + (i % 3) * 40;
    const bounds = win2.getBounds();
    win2.setBounds({ x: bounds.x, y: bounds.y, width: 420, height });
    const [w, h] = win2.getContentSize();
    if (w !== 420) drifts2.push({ step: i, actual: `${w}x${h}` });
  }
  log('setBounds 方式宽度漂移次数:', drifts2.length);

  app.exit(0);
});
