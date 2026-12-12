'use strict';

/**
 * 在真实 Electron 环境里验证「配置解密 + 实际请求」这条链路。
 * 用法：node scripts/start.js scripts/api-test.js
 */

const path = require('path');
const { app } = require('electron');

const ROOT = path.join(__dirname, '..');
const { initConfig } = require(path.join(ROOT, 'src', 'main', 'core', 'config.js'));
const { TranslationCache } = require(path.join(ROOT, 'src', 'main', 'core', 'cache.js'));
const { Translator } = require(path.join(ROOT, 'src', 'main', 'core', 'translator.js'));

const log = (...args) => console.log('[api-test]', ...args);

app.on('window-all-closed', event => event.preventDefault());

// 用 electron 直接跑脚本时，app.getName() 是 "Electron"，userData 会指向
// AppData\Roaming\Electron。这里显式指到产品目录，保证读到真实配置。
app.setPath('userData', path.join(app.getPath('appData'), 'ai-translate'));

app.whenReady().then(async () => {
  const config = initConfig({
    dir: app.getPath('userData'),
    sharedDir: path.join(ROOT, 'extension', 'shared')
  });
  await config.prepare();

  const cfg = config.getAll();
  log('userData:', app.getPath('userData'));
  log('hasApiKey:', cfg.hasApiKey, '| 长度:', (cfg.apiKey || '').length, '| 加密存储:', cfg.secureStorage);
  log('apiBaseUrl:', cfg.apiBaseUrl);
  log('textModel:', cfg.textModel);
  log('告警:', cfg.warnings.length ? cfg.warnings.join(' | ') : '无');

  if (!cfg.hasApiKey) {
    log('结论：API Key 解不出来，这就是连接失败的原因');
    app.exit(1);
    return;
  }

  const started = Date.now();
  try {
    // 走真实路径：Translator -> provider，并且带上 AbortSignal
    // （上一版就是 signal 传错位置导致 fetchImpl is not a function）
    const cache = new TranslationCache({
      filePath: path.join(app.getPath('userData'), 'translation-cache.json'),
      debounceMs: 10
    });
    const translator = new Translator({
      config,
      cache,
      sharedDir: path.join(ROOT, 'extension', 'shared')
    });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    let streamed = 0;
    const result = await translator.translate({
      text: 'Hello, this is a connectivity test.',
      signal: controller.signal,
      onDelta: () => {
        streamed += 1;
      }
    });
    clearTimeout(timeout);

    log('请求成功', `${Date.now() - started}ms`, `流式回调 ${streamed} 次`);
    log('译文:', JSON.stringify(result.text.slice(0, 60)));
  } catch (err) {
    log('请求失败', `${Date.now() - started}ms`);
    log('  name:', err.name);
    log('  message:', err.message);
    log('  hint:', err.hint || '(无)');
    log('  detail:', String(err.detail || '').slice(0, 300));
  }

  app.exit(0);
});
