'use strict';

const path = require('path');
const { app } = require('electron');
const { spawn } = require('child_process');

const script = path.join(__dirname, '..', 'src', 'main', 'features', 'uia-host.ps1');
const log = (...args) => console.log('[spawn-test]', ...args);

app.on('window-all-closed', event => event.preventDefault());

app.whenReady().then(() => {
  log('script =', script);
  log('exists =', require('fs').existsSync(script));

  const started = Date.now();
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );

  child.stdout.on('data', chunk => log('STDOUT+' + (Date.now() - started) + 'ms:', JSON.stringify(String(chunk)).slice(0, 300)));
  child.stderr.on('data', chunk => log('STDERR:', String(chunk).slice(0, 400)));
  child.on('error', err => log('ERROR 事件:', err.message));
  child.on('exit', (code, signal) => log('EXIT:', code, signal));
  child.on('spawn', () => log('spawn 事件', (Date.now() - started) + 'ms'));

  setTimeout(() => {
    log('写入 READ');
    try {
      child.stdin.write('READ\n');
    } catch (err) {
      log('写入失败:', err.message);
    }
  }, 1500);

  setTimeout(() => {
    log('结束');
    try { child.kill(); } catch (_) {}
    app.exit(0);
  }, 7000);
});
