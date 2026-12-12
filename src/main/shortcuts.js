'use strict';

/**
 * 全局快捷键。
 *
 * 旧实现不检查 register 返回值，冲突时功能静默失效。这里把失败项收集起来，
 * 交由设置页明确告知用户（例如 VS Code 也占用 Ctrl+Shift+S）。
 */

const { globalShortcut } = require('electron');

const SHORTCUTS = [
  { accelerator: 'CommandOrControl+Shift+S', action: 'startCapture', label: '截屏翻译' },
  { accelerator: 'CommandOrControl+Shift+T', action: 'translateSelection', label: '取当前选区' }
];

function registerShortcuts({ actions, logger = console }) {
  const failures = [];

  for (const item of SHORTCUTS) {
    // 动作名必须和 main.js 的 actions 对应。写错名字的话快捷键会"按了没反应"，
    // 而且在日志里只留一行 is not a function，很难联想到是命名问题。
    if (typeof actions[item.action] !== 'function') {
      failures.push({ accelerator: item.accelerator, label: item.label, reason: `未实现的动作 ${item.action}` });
      logger.error(`[shortcut] ${item.label} 绑定的动作 ${item.action} 不存在，快捷键未注册`);
      continue;
    }

    let ok = false;
    try {
      ok = globalShortcut.register(item.accelerator, () => {
        try {
          const result = actions[item.action]();
          if (result && typeof result.catch === 'function') {
            result.catch(err => logger.error(`[shortcut] ${item.accelerator} 执行失败:`, err.message));
          }
        } catch (err) {
          logger.error(`[shortcut] ${item.accelerator} 执行失败:`, err.message);
        }
      });
    } catch (err) {
      logger.warn(`[shortcut] 注册 ${item.accelerator} 抛错:`, err.message);
    }

    if (!ok) {
      failures.push({ accelerator: item.accelerator, label: item.label, reason: '被其它程序占用' });
      logger.warn(`[shortcut] ${item.accelerator}（${item.label}）被其它程序占用，注册失败`);
    }
  }

  return failures;
}

function unregisterShortcuts() {
  globalShortcut.unregisterAll();
}

module.exports = { registerShortcuts, unregisterShortcuts, SHORTCUTS };
