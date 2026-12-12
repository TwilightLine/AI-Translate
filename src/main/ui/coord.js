'use strict';

/**
 * 坐标换算的唯一实现。
 *
 * 旧代码在这里踩了两个坑：
 * 1. 调用了不存在的 `screen.screenToDIP`（真实方法名是 `screenToDipPoint`），
 *    导致永远走手写公式，多屏/缩放下错位；
 * 2. 物理坐标与 DIP 坐标在不同函数里各自换算，规则不一致。
 *
 * 现在只允许通过本模块换算，其它模块一律不碰 scaleFactor。
 * UIA 返回的是物理像素，Electron 的窗口 API 用 DIP。
 */

function electronScreen() {
  // 纯 Node 环境（单元测试）里没有 Electron，直接抛错让调用方走兜底，
  // 避免 require('electron') 触发二进制下载。
  if (!process.versions.electron) throw new Error('not running in Electron');
  const { screen } = require('electron');
  return screen;
}

/**
 * 物理像素点 → DIP。
 * Windows 下使用 Electron 原生实现；其它平台按所在 display 缩放兜底（可能不精确，
 * 但那些平台没有 UIA 取词链路，实际不会走到）。
 */
function toDipPoint(point) {
  const x = Math.round(Number(point && point.x) || 0);
  const y = Math.round(Number(point && point.y) || 0);

  try {
    const screen = electronScreen();
    if (typeof screen.screenToDipPoint === 'function') {
      const converted = screen.screenToDipPoint({ x, y });
      if (converted && Number.isFinite(converted.x) && Number.isFinite(converted.y)) return converted;
    }
  } catch (_) {
    /* 落到兜底 */
  }

  return fallbackPoint(x, y);
}

function fallbackPoint(x, y) {
  try {
    const screen = electronScreen();
    const displays = screen.getAllDisplays() || [];
    let best = null;
    let bestScore = Infinity;

    for (const display of displays) {
      const scale = display.scaleFactor || 1;
      const bounds = display.bounds;
      const originX = bounds.x * scale;
      const originY = bounds.y * scale;
      const inside = x >= originX - 2 && y >= originY - 2;
      if (!inside) continue;
      const score = Math.abs(x - originX) + Math.abs(y - originY);
      if (score < bestScore) {
        bestScore = score;
        best = display;
      }
    }

    if (best) {
      const scale = best.scaleFactor || 1;
      return {
        x: best.bounds.x + (x - best.bounds.x * scale) / scale,
        y: best.bounds.y + (y - best.bounds.y * scale) / scale
      };
    }
  } catch (_) {
    /* 忽略 */
  }
  return { x, y };
}

/** 物理像素矩形 → DIP 矩形 */
function toDipRect(rect) {
  if (!rect) return null;
  try {
    const screen = electronScreen();
    if (typeof screen.screenToDipRect === 'function') {
      const converted = screen.screenToDipRect(null, {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.max(1, Math.round(rect.width || rect.w || 1)),
        height: Math.max(1, Math.round(rect.height || rect.h || 1))
      });
      if (converted && Number.isFinite(converted.width)) return converted;
    }
  } catch (_) {
    /* 落到兜底 */
  }

  const topLeft = toDipPoint({ x: rect.x, y: rect.y });
  const bottomRight = toDipPoint({
    x: rect.x + (rect.width || rect.w || 0),
    y: rect.y + (rect.height || rect.h || 0)
  });
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: Math.max(1, bottomRight.x - topLeft.x),
    height: Math.max(1, bottomRight.y - topLeft.y)
  };
}

/** 取某个点所在显示器的工作区（DIP） */
function getWorkArea(point) {
  try {
    const screen = electronScreen();
    const display = screen.getDisplayNearestPoint({
      x: Math.round((point && point.x) || 0),
      y: Math.round((point && point.y) || 0)
    });
    return display.workArea;
  } catch (_) {
    return { x: 0, y: 0, width: 1920, height: 1080 };
  }
}

/** 把窗口矩形夹到所在显示器的工作区内 */
function clampToWorkArea({ x, y, width, height }) {
  const area = getWorkArea({ x, y });

  let nextX = Math.round(x);
  let nextY = Math.round(y);

  if (nextX + width > area.x + area.width) nextX = area.x + area.width - width;
  if (nextX < area.x) nextX = area.x;
  if (nextY + height > area.y + area.height) nextY = area.y + area.height - height;
  if (nextY < area.y) nextY = area.y;

  return { x: nextX, y: nextY, width, height };
}

module.exports = { toDipPoint, toDipRect, clampToWorkArea, getWorkArea, fallbackPoint };
