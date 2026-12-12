'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { normalizeTranslation } = require('../../src/main/core/normalize');

test('去掉 Markdown 加粗标记', () => {
  assert.equal(normalizeTranslation('我们**主要**关注需求量'), '我们主要关注需求量');
  assert.equal(normalizeTranslation('__重点__内容'), '重点内容');
});

test('去掉行内代码与删除线标记', () => {
  assert.equal(normalizeTranslation('执行 `npm test` 即可'), '执行 npm test 即可');
  assert.equal(normalizeTranslation('这是~~删除~~内容'), '这是删除内容');
});

test('去掉标题井号', () => {
  assert.equal(normalizeTranslation('## 需求函数'), '需求函数');
});

test('LaTeX 定界符被去掉，内容保留', () => {
  assert.equal(normalizeTranslation('价格 \\(p_s\\) 为每磅 0.20 美元'), '价格 p_s 为每磅 0.20 美元');
  assert.equal(normalizeTranslation('\\[ Q = 8.56 - p \\]'), 'Q = 8.56 - p');
});

test('LaTeX 符号被换成 Unicode', () => {
  assert.equal(normalizeTranslation('0.3 \\times 0.2'), '0.3 × 0.2');
  assert.equal(normalizeTranslation('a \\leq b \\geq c'), 'a ≤ b ≥ c');
  assert.equal(normalizeTranslation('\\alpha + \\beta'), 'α + β');
  assert.equal(normalizeTranslation('12 - p \\qquad (2.3)'), '12 - p  (2.3)');
});

test('包裹型命令只去掉命令本身', () => {
  assert.equal(normalizeTranslation('\\text{总需求}'), '总需求');
  assert.equal(normalizeTranslation('\\left( x \\right)'), '( x )');
});

test('完整的教材公式段被整理成线性文本', () => {
  const input = '\\[\nQ = 8.56 - p - 0.3p_s + 0.1Y\n\\]\n\\[\n= 8.56 - p - (0.3 \\times 0.2) + (0.1 \\times 35)\n\\]';
  const output = normalizeTranslation(input);
  assert.equal(output.includes('\\'), false, '不应残留反斜杠');
  assert.equal(output.includes('\\times'), false);
  assert.ok(output.includes('8.56 - p - 0.3p_s + 0.1Y'));
  assert.ok(output.includes('× 0.2'));
});

test('不误伤数学乘号：单个星号保持原样', () => {
  assert.equal(normalizeTranslation('a * b = c'), 'a * b = c');
});

test('不误伤 Windows 路径里的反斜杠', () => {
  assert.equal(normalizeTranslation('打开 C:\\Users\\name 目录'), '打开 C:\\Users\\name 目录');
});

test('不误伤普通下划线文本', () => {
  assert.equal(normalizeTranslation('变量 p_s 与 p_d'), '变量 p_s 与 p_d');
});

test('OCR 的实心方块项目符号统一成圆点', () => {
  assert.equal(normalizeTranslation('■ 通常，我们关注需求'), '• 通常，我们关注需求');
  assert.equal(normalizeTranslation('● 第二点'), '• 第二点');
});

test('代码围栏只留内容', () => {
  assert.equal(normalizeTranslation('```js\nconst a = 1;\n```'), 'const a = 1;');
});

test('压缩多余空行与行尾空格', () => {
  assert.equal(normalizeTranslation('第一行   \n\n\n\n第二行'), '第一行\n\n第二行');
});

test('空输入安全返回空串', () => {
  assert.equal(normalizeTranslation(''), '');
  assert.equal(normalizeTranslation(null), '');
  assert.equal(normalizeTranslation(undefined), '');
});

test('已经干净的译文不被改动', () => {
  const clean = '通常，我们主要关注需求量与商品价格之间的关系。\n\n例如，给定糖的价格为每磅 0.20 美元。';
  assert.equal(normalizeTranslation(clean), clean);
});
