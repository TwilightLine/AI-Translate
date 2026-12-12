'use strict';

/**
 * UIA 取词宿主（Node 侧）。
 *
 * 一个常驻 PowerShell 进程，串行处理 READ 请求。相比旧实现（每次划词起两个 powershell.exe、
 * 其中一个还要 Add-Type 编译 UIAutomation）：
 * - 冷启动只发生一次；
 * - 一次调用同时拿到文本和矩形，不需要二次请求；
 * - 不模拟 Ctrl+C、不碰剪贴板。
 *
 * 可靠性：单次请求超时即杀掉进程、下次请求惰性重启，避免 UIA 卡死拖垮整个软件。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const READ_TIMEOUT_MS = 1500;
const COPY_TIMEOUT_MS = 2600; // 内部最多等 600ms 剪贴板变化，留足余量
const START_TIMEOUT_MS = 8000; // 首次启动要 Add-Type 三个程序集，给宽一点

class UiaHost {
  constructor({ scriptPath, logger = console } = {}) {
    this.scriptPath = scriptPath || path.join(__dirname, 'uia-host.ps1');
    this.logger = logger;
    this.child = null;
    this.ready = false;
    this.starting = null;
    this.pending = null;
    this.queue = Promise.resolve();
    this.disabledReason = null;
    this.lastError = null;
  }

  get available() {
    return !this.disabledReason;
  }

  get status() {
    return {
      available: this.available,
      ready: this.ready,
      scriptPath: this.scriptPath,
      lastError: this.lastError,
      disabledReason: this.disabledReason
    };
  }

  ensureStarted() {
    if (this.child && this.ready) return Promise.resolve(true);
    if (this.starting) return this.starting;

    this.starting = new Promise(resolve => {
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        this.starting = null;
        resolve(value);
      };

      let child;
      try {
        if (!fs.existsSync(this.scriptPath)) {
          throw new Error(`取词脚本不存在：${this.scriptPath}`);
        }
        child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
        );
      } catch (err) {
        this.disabledReason = `无法启动取词服务：${err.message}`;
        this.lastError = this.disabledReason;
        this.logger.warn('[uia]', this.disabledReason);
        finish(false);
        return;
      }

      this.child = child;
      this.ready = false;

      const timer = setTimeout(() => {
        this.lastError = '取词服务启动超时（PowerShell 未在 6 秒内就绪）';
        this.logger.warn('[uia]', this.lastError);
        this.kill();
        finish(false);
      }, START_TIMEOUT_MS);

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', line => this.handleLine(line, finish, timer));

      // 子进程先退出时，往已关闭的管道写入会抛 EPIPE。
      // 这类错误必须以事件监听的方式吞掉，否则会变成 uncaughtException 弹窗。
      child.stdin.on('error', () => {});
      child.stdout.on('error', () => {});
      child.stderr.on('error', () => {});

      child.stderr.on('data', chunk => {
        const text = String(chunk).trim();
        if (text) this.logger.warn('[uia:stderr]', text.slice(0, 300));
      });

      child.on('error', err => {
        this.disabledReason = `取词服务启动失败：${err.message}`;
        clearTimeout(timer);
        finish(false);
      });

      child.on('exit', () => {
        this.child = null;
        this.ready = false;
        if (this.pending) {
          clearTimeout(this.pending.timer);
          const pending = this.pending;
          this.pending = null;
          pending.resolve({ ok: false, reason: 'host-exit' });
        }
      });
    });

    return this.starting;
  }

  handleLine(line, finishStart, startTimer) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (_) {
      return;
    }

    if (message.ready) {
      this.ready = true;
      clearTimeout(startTimer);
      finishStart(true);
      this.logger.log('[uia] 取词服务已就绪');
      return;
    }

    if (this.pending) {
      clearTimeout(this.pending.timer);
      const pending = this.pending;
      this.pending = null;
      pending.resolve(message);
    }
  }

  /** 串行化请求：UIA host 是单线程的，交叉请求会错配响应 */
  read() {
    return this.send('READ', READ_TIMEOUT_MS);
  }

  /**
   * 复制取词：备份剪贴板 → 发送 Ctrl+C → 等剪贴板变化 → 读取 → 恢复。
   * 只在 READ 明确报告 no-textpattern 时使用，作为兼容自绘界面的兜底。
   */
  copy() {
    return this.send('COPY', COPY_TIMEOUT_MS);
  }

  send(command, timeoutMs) {
    this.queue = this.queue.then(
      () => this.sendOnce(command, timeoutMs),
      () => this.sendOnce(command, timeoutMs)
    );
    return this.queue;
  }

  async sendOnce(command, timeoutMs) {
    if (!this.available) return { ok: false, reason: this.disabledReason };

    const started = await this.ensureStarted();
    if (!started) return { ok: false, reason: this.disabledReason || 'host-unavailable' };

    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending = null;
        this.logger.warn(`[uia] ${command} 超时，重启取词服务`);
        this.kill();
        resolve({ ok: false, reason: 'timeout' });
      }, timeoutMs);

      this.pending = { resolve, timer };

      try {
        this.child.stdin.write(`${command}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending = null;
        this.kill();
        resolve({ ok: false, reason: 'write-failed' });
      }
    });
  }

  kill() {
    if (this.child) {
      // 先断开 stdin 再 kill，避免向已退出的进程写入造成 EPIPE
      try {
        this.child.stdin.destroy();
      } catch (_) {
        /* 忽略 */
      }
      try {
        this.child.kill();
      } catch (_) {
        /* 忽略 */
      }
    }
    this.child = null;
    this.ready = false;
    this.starting = null;
  }

  stop() {
    this.kill();
  }
}

/**
 * 把 UIA 原始结果规整成上层能直接用的结构。
 * rect 为物理像素，坐标换算交给 coord 模块（这里不碰 scaleFactor）。
 */
function normalizeUiaResult(raw, limits = { maxLength: 2000 }) {
  if (!raw || !raw.ok) return { hasSelection: false, reason: raw && raw.reason ? raw.reason : 'unknown' };
  if (raw.empty) return { hasSelection: false, reason: 'empty' };

  const text = String(raw.text || '').trim();
  if (!text) return { hasSelection: false, reason: 'empty' };
  if (text.length > limits.maxLength) return { hasSelection: false, reason: 'too-long' };

  const width = Number(raw.w) || 0;
  const height = Number(raw.h) || 0;
  const hasRect = width > 0 && height > 0;

  return {
    hasSelection: true,
    text,
    rect: hasRect
      ? { x: Number(raw.x) || 0, y: Number(raw.y) || 0, width, height }
      : null
  };
}

module.exports = { UiaHost, normalizeUiaResult, READ_TIMEOUT_MS };
