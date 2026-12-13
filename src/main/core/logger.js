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

// 仅记录白名单模块，不记录错误正文、URL、请求参数或用户文本。
function eventName(first) {
  const match = typeof first === 'string' && /^\[(main|config|ipc|cache|server|translator|selection|screenshot|watcher|tray)\]/.exec(first);
  return match ? match[0] : '[app]';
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
    const line = `${new Date().toISOString()} [${level}] ${eventName(args[0])}\n`;
    try {
      this.rotateIfNeeded();
      fs.appendFileSync(this.filePath, line, 'utf8');
    } catch (_) {
      /* 写入失败不影响主流程 */
    }
  }
}

/** 把 console 的四个方法旁路到文件，控制台采用同一隐私规则 */
function installConsoleBridge(logger) {
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level] ? console[level].bind(console) : console.log.bind(console);
    console[level] = (...args) => {
      try {
        original(eventName(args[0]));
      } catch (_) {
        /* 忽略 */
      }
      logger.write(level, args);
    };
  }
}

module.exports = { Logger, installConsoleBridge };
