'use strict';

/**
 * 译文后处理：把模型残留的 Markdown / LaTeX 标记转成人能直接读的纯文本。
 *
 * 为什么需要：气泡和结果面板是纯文本渲染，模型一旦输出 `**加粗**`、`\(p_s\)`、
 * `\[ ... \]`、`\times`，用户看到的就是一堆符号。提示词里已经要求"输出纯文本"，
 * 但不同模型的服从度不一样，必须有一层兜底，否则复制出去的译文也带着标记。
 *
 * 设计取舍：
 * - 只处理「一定不是正文」的标记，宁可少清理也不误伤内容；
 * - 不做 Markdown 渲染（不生成 HTML），避免 XSS 与流式渲染的复杂度；
 * - 斜体 `*...*` 不处理：数学里的乘号会被误伤，`a * b` 必须原样保留。
 */

// 顺序有意义：长命令在前，避免 \le 先匹配掉 \leq 的一部分
const LATEX_SYMBOLS = [
  ['\\qquad', '  '],
  ['\\quad', '  '],
  ['\\times', '×'],
  ['\\div', '÷'],
  ['\\cdot', '·'],
  ['\\pm', '±'],
  ['\\mp', '∓'],
  ['\\leq', '≤'],
  ['\\le', '≤'],
  ['\\geq', '≥'],
  ['\\ge', '≥'],
  ['\\neq', '≠'],
  ['\\ne', '≠'],
  ['\\approx', '≈'],
  ['\\equiv', '≡'],
  ['\\infty', '∞'],
  ['\\propto', '∝'],
  ['\\sum', '∑'],
  ['\\prod', '∏'],
  ['\\int', '∫'],
  ['\\partial', '∂'],
  ['\\sqrt', '√'],
  ['\\rightarrow', '→'],
  ['\\to', '→'],
  ['\\leftarrow', '←'],
  ['\\alpha', 'α'],
  ['\\beta', 'β'],
  ['\\gamma', 'γ'],
  ['\\delta', 'δ'],
  ['\\epsilon', 'ε'],
  ['\\theta', 'θ'],
  ['\\lambda', 'λ'],
  ['\\mu', 'μ'],
  ['\\pi', 'π'],
  ['\\rho', 'ρ'],
  ['\\sigma', 'σ'],
  ['\\phi', 'φ'],
  ['\\omega', 'ω'],
  ['\\Delta', 'Δ'],
  ['\\Omega', 'Ω'],
  ['\\%', '%'],
  ['\\&', '&'],
  ['\\_', '_'],
  ['\\,', ' '],
  ['\\;', ' '],
  ['\\!', '']
];

// 这些命令只是包裹内容，去掉命令本身即可（参数原样保留）
const LATEX_WRAPPERS = ['\\text', '\\mathrm', '\\mathbf', '\\mathit', '\\left', '\\right', '\\displaystyle'];

function normalizeTranslation(input) {
  if (input == null) return '';
  let text = String(input);
  if (!text) return '';

  // 1. 代码围栏 → 只留内容
  text = text.replace(/```[a-zA-Z]*\n?([\s\S]*?)```/g, '$1');

  // 2. LaTeX 数学定界符与转义花括号
  text = text.replace(/\\\[|\\\]|\\\(|\\\)|\$\$/g, '');
  text = text.replace(/\\([{}])/g, '$1');

  // 3. 包裹型命令：\text{内容} → 内容；无花括号的直接去掉命令名
  for (const wrapper of LATEX_WRAPPERS) {
    const escaped = wrapper.replace(/\\/g, '\\\\');
    text = text.replace(new RegExp(`${escaped}\\s*\\{([^{}]*)\\}`, 'g'), '$1');
    text = text.split(wrapper).join('');
  }

  // 4. 符号型命令
  for (const [command, symbol] of LATEX_SYMBOLS) {
    text = text.split(command).join(symbol);
  }

  // 5. 剩余未知命令：只在「行首 / 空白 / 标点之后」才当作 LaTeX 命令删除，
  //    否则会把 C:\Users 这类路径里的反斜杠一起吃掉。
  text = text.replace(/(^|[\s(\[{<，。；：、,;])\\[a-zA-Z]{2,}/g, '$1');

  // 6. Markdown：加粗、行内代码、删除线、标题井号
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  text = text.replace(/__([^_\n]+)__/g, '$1');
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/~~([^~\n]+)~~/g, '$1');
  text = text.replace(/^#{1,6}\s+/gm, '');

  // 7. OCR 常把项目符号识别成实心方块，统一成圆点
  text = text.replace(/^[■▪▫◆◇●○]\s*/gm, '• ');

  // 8. 收敛空行与行尾空格
  text = text
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{3,}/g, '  ');

  return text.trim();
}

module.exports = { normalizeTranslation, LATEX_SYMBOLS };
