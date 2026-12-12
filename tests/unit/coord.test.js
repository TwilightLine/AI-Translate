'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { toDipPoint, toDipRect, clampToWorkArea, fallbackPoint } = require('../../src/main/ui/coord');

test('没有 Electron 屏幕 API 时坐标原样返回，不抛错', () => {
  assert.deepEqual(toDipPoint({ x: 120, y: 340 }), { x: 120, y: 340 });
  assert.deepEqual(toDipPoint(null), { x: 0, y: 0 });
});

test('矩形换算保持宽高', () => {
  const rect = toDipRect({ x: 10, y: 20, width: 100, height: 50 });
  assert.equal(rect.x, 10);
  assert.equal(rect.y, 20);
  assert.equal(rect.width, 100);
  assert.equal(rect.height, 50);
});

test('toDipRect 接受 UIA 风格的 w/h 字段', () => {
  const rect = toDipRect({ x: 5, y: 6, w: 30, h: 40 });
  assert.equal(rect.width, 30);
  assert.equal(rect.height, 40);
});

test('fallbackPoint 在没有屏幕信息时退化为原值', () => {
  assert.deepEqual(fallbackPoint(7, 8), { x: 7, y: 8 });
});

test('clampToWorkArea 把越界窗口拉回可视区', () => {
  const clamped = clampToWorkArea({ x: 5000, y: 5000, width: 400, height: 200 });
  assert.ok(clamped.x + clamped.width <= 1920, '右侧不应超出工作区');
  assert.ok(clamped.y + clamped.height <= 1080, '底部不应超出工作区');
  assert.ok(clamped.x >= 0);
  assert.ok(clamped.y >= 0);
});

test('clampToWorkArea 不改变本来就合法的位置', () => {
  const clamped = clampToWorkArea({ x: 100, y: 100, width: 400, height: 200 });
  assert.equal(clamped.x, 100);
  assert.equal(clamped.y, 100);
});
