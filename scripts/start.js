'use strict';

/**
 * 启动器（也用于跑诊断脚本）。
 *
 * 某些环境（CI、被其它 Electron 应用拉起的子进程）会带上 ELECTRON_RUN_AS_NODE=1，
 * 这会让 electron.exe 以纯 Node 模式运行，表现为「双击后什么都没发生」。
 * 这里显式清掉该变量再启动。
 *
 * 用法：
 *   node scripts/start.js                       启动应用
 *   node scripts/start.js scripts/diagnose.js   跑诊断
 */

const path = require('path');
const { spawn } = require('child_process');

const electronBinary = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const args = process.argv.slice(2);
const target = args.length ? path.resolve(args[0]) : path.join(__dirname, '..');
const rest = args.slice(1);

const child = spawn(electronBinary, [target, ...rest], {
  stdio: 'inherit',
  env,
  windowsHide: false
});

child.on('exit', code => process.exit(code == null ? 0 : code));
child.on('error', err => {
  console.error('启动失败:', err.message);
  process.exit(1);
});
