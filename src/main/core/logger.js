'use strict';

/**
 * 文件日志。
 *
 * 桌面端出问题时用户看不到控制台，没有日志就只能靠猜。这里把 console 全部旁路到
 * userData/logs/main.log（单文件超过 512KB 轮转一次），并在设置页提供"打开日志"。
 */

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 512 * 1024;

function formatArg(value) {
  if (value instanceof Error) return value.stack || value.message;
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

class Logger {
  constructor({ dir, fileName = 'main.log' }) {
    this.dir = dir;
    this.filePath = path.join(dir, fileName);
    this.available = false;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.available = true;
    } catch (_) {
      /* 无写权限时静默降级 */
    }
  }

  rotateIfNeeded() {
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.size > MAX_BYTES) fs.renameSync(this.filePath, `${this.filePath}.1`);
    } catch (_) {
      /* 文件不存在，无需轮转 */
    }
  }

  write(level, args) {
    if (!this.available) return;
    const line = `${new Date().toISOString()} [${level}] ${args.map(formatArg).join(' ')}\n`;
    try {
      this.rotateIfNeeded();
      fs.appendFileSync(this.filePath, line, 'utf8');
    } catch (_) {
      /* 写入失败不影响主流程 */
    }
  }
}

/** 把 console 的四个方法旁路到文件，保留原本的控制台输出 */
function installConsoleBridge(logger) {
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level] ? console[level].bind(console) : console.log.bind(console);
    console[level] = (...args) => {
      try {
        original(...args);
      } catch (_) {
        /* 忽略 */
      }
      logger.write(level, args);
    };
  }
}

module.exports = { Logger, installConsoleBridge };
