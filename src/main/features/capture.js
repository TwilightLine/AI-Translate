'use strict';

/**
 * 截屏抓取。
 *
 * 关键修正：调用方必须**先隐藏遮罩窗口**再调用本函数，并等待合成器刷新。
 * 旧实现是在遮罩还挂在屏幕上时就 getSources()，结果把 35% 黑幕和虚线框一起截进图里，
 * OCR 直接吃了一张变暗的图。
 *
 * 多屏：按框选区域所在显示器取对应的 screen source，不再写死主屏。
 */

const { desktopCapturer, screen } = require('electron');

const DEFAULT_SETTLE_MS = 140;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @param {object} options
 * @param {{x:number,y:number,width:number,height:number}} options.region  DIP 坐标，绝对屏幕位置
 * @param {string} [options.displayId] 指定显示器（框选发生在哪块屏）
 * @param {number} [options.settleMs] 等待遮罩消失的时间
 * @returns {Promise<string>} data URL
 */
async function grabRegion({ region, displayId, settleMs = DEFAULT_SETTLE_MS } = {}) {
  if (!region || region.width <= 0 || region.height <= 0) throw new Error('框选区域无效');

  if (settleMs > 0) await delay(settleMs);

  const display = resolveDisplay(region, displayId);
  const scale = display.scaleFactor || 1;
  const thumbSize = {
    width: Math.round(display.bounds.width * scale),
    height: Math.round(display.bounds.height * scale)
  };

  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: thumbSize });
  if (!sources.length) throw new Error('无法获取屏幕画面');

  const source = sources.find(item => String(item.display_id) === String(display.id)) || sources[0];
  const image = source.thumbnail;
  if (image.isEmpty()) throw new Error('截图为空');

  const imageSize = image.getSize();
  const ratio = imageSize.width / display.bounds.width;

  const crop = {
    x: Math.round((region.x - display.bounds.x) * ratio),
    y: Math.round((region.y - display.bounds.y) * ratio),
    width: Math.round(region.width * ratio),
    height: Math.round(region.height * ratio)
  };

  crop.x = clamp(crop.x, 0, Math.max(0, imageSize.width - 1));
  crop.y = clamp(crop.y, 0, Math.max(0, imageSize.height - 1));
  crop.width = clamp(crop.width, 1, imageSize.width - crop.x);
  crop.height = clamp(crop.height, 1, imageSize.height - crop.y);

  const cropped = image.crop(crop);
  return `data:image/png;base64,${cropped.toPNG().toString('base64')}`;
}

function resolveDisplay(region, displayId) {
  const displays = screen.getAllDisplays();
  if (displayId) {
    const matched = displays.find(item => String(item.id) === String(displayId));
    if (matched) return matched;
  }
  const center = {
    x: Math.round(region.x + region.width / 2),
    y: Math.round(region.y + region.height / 2)
  };
  return screen.getDisplayNearestPoint(center) || screen.getPrimaryDisplay();
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

module.exports = { grabRegion, DEFAULT_SETTLE_MS, clamp };
