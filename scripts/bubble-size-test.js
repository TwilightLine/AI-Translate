'use strict';

/**
 * 复现气泡尺寸循环：真实加载 bubble.html，让 renderer 自己上报高度，
 * 观察主进程收到的 resize 请求是否收敛。
 */

const path = require('path');
const { app, ipcMain } = require('electron');

const ROOT = path.join(__dirname, '..');
const { WindowPool } = require(path.join(ROOT, 'src', 'main', 'ui', 'windows.js'));

const history = [];
const log = (...args) => console.log('[size-test]', ...args);

app.on('window-all-closed', event => event.preventDefault());

app.whenReady().then(async () => {
  const pool = new WindowPool({
    preloadPath: path.join(ROOT, 'src', 'main', 'preload.js'),
    rendererDir: path.join(ROOT, 'src', 'renderer')
  });

  // 复刻真实 handler：renderer 上报高度 → 主进程改内容区尺寸
  ipcMain.handle('bubble:resize', (event, height) => {
    const win = pool.get('bubble');
    if (!win) return false;
    const before = win.getContentSize();
    history.push({ requested: Math.round(Number(height) || 0), before: before.join('x') });
    pool.setSize('bubble', 420, height);
    return true;
  });

  const win = pool.ensure('bubble');
  pool.setSize('bubble', 420, 190);
  pool.setPosition('bubble', 120, 120);
  win.show();

  await new Promise(r => setTimeout(r, 1500));
  log('加载完成后 contentSize:', JSON.stringify(win.getContentSize()), '| resize 调用:', history.length);

  history.length = 0;
  pool.send('bubble', 'bubble:data', {
    original: '这是一段用于测试的原文。',
    text: '这是一段比较长的译文内容，用来触发滚动与高度重算。'.repeat(20),
    streaming: false,
    error: false,
    pinned: false
  });

  await new Promise(r => setTimeout(r, 2500));
  log('注入长文本后 contentSize:', JSON.stringify(win.getContentSize()), '| resize 调用:', history.length);
  log('前 6 次请求:', JSON.stringify(history.slice(0, 6)));
  log('后 6 次请求:', JSON.stringify(history.slice(-6)));

  const heights = history.map(item => item.requested);
  const unique = [...new Set(heights)];
  log('出现过的请求高度:', JSON.stringify(unique.slice(0, 12)), unique.length > 12 ? `共 ${unique.length} 种` : '');

  // 模拟拖动：连续改变窗口位置，观察内容区尺寸是否被影响
  history.length = 0;
  const startSize = win.getContentSize();
  let x = 140;
  let y = 140;
  for (let i = 0; i < 80; i += 1) {
    pool.setPosition('bubble', x + i * 4, y + i * 2);
    await new Promise(r => setTimeout(r, 8));
  }
  const afterDrag = win.getContentSize();
  log('模拟拖动 80 次后 contentSize:', JSON.stringify(afterDrag), '(拖动前', JSON.stringify(startSize) + ')');
  log('拖动期间 resize 调用:', history.length);

  // 再模拟一次"内容更新 + 拖动交错"（真实场景：流式输出时拖）
  history.length = 0;
  for (let i = 0; i < 10; i += 1) {
    pool.setPosition('bubble', 400 + i * 3, 400 + i * 2);
    pool.send('bubble', 'bubble:data', {
      original: '原文',
      text: `第 ${i} 次流式更新`.repeat(15),
      streaming: i < 9,
      error: false,
      pinned: false
    });
    await new Promise(r => setTimeout(r, 120));
  }
  await new Promise(r => setTimeout(r, 800));
  log('交错更新后 contentSize:', JSON.stringify(win.getContentSize()), '| resize 调用:', history.length);
  log('请求高度序列:', JSON.stringify(history.map(item => item.requested)));

  app.exit(0);
});
