'use strict';

/**
 * 提示词与语言表：唯一来源是 extension/shared/*.json（扩展与桌面端共用同一份，
 * 避免两处硬编码需要手工同步）。
 */

const fs = require('fs');
const path = require('path');

let cache = null;

function load(sharedDir) {
  if (cache) return cache;

  const read = file => {
    try {
      return JSON.parse(fs.readFileSync(path.join(sharedDir, file), 'utf8'));
    } catch (err) {
      throw new Error(`无法读取共享资源 ${file}：${err.message}`);
    }
  };

  cache = {
    prompts: read('prompts.json'),
    languages: read('languages.json')
  };
  return cache;
}

function reset() {
  cache = null;
}

/** 只替换已知占位符，不做模板求值，避免文本里的 {{...}} 被误解析 */
function fillTemplate(template, vars) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
  );
}

function languageName(languages, code) {
  return languages[code] || code || '目标语言';
}

function buildTextMessages(prompts, { text, source, target }) {
  const { languages } = cache || { languages: {} };
  const targetName = languageName(languages, target);
  const sourceName = source === 'auto' ? '自动识别' : languageName(languages, source);
  return [
    { role: 'system', content: prompts.text.system },
    { role: 'user', content: fillTemplate(prompts.text.user, { text, target: targetName, source: sourceName }) }
  ];
}

function buildBatchMessages(prompts, { items, source, target }) {
  const { languages } = cache || { languages: {} };
  const targetName = languageName(languages, target);
  const sourceName = source === 'auto' ? '自动识别' : languageName(languages, source);
  return [
    { role: 'system', content: prompts.batch.system },
    {
      role: 'user',
      content: fillTemplate(prompts.batch.user, {
        json: JSON.stringify(items),
        target: targetName,
        source: sourceName
      })
    }
  ];
}

function buildImageMessages(prompts, { dataUrl, target }) {
  const { languages } = cache || { languages: {} };
  return [
    { role: 'system', content: prompts.image.system },
    {
      role: 'user',
      content: [
        { type: 'text', text: fillTemplate(prompts.image.user, { target: languageName(languages, target) }) },
        { type: 'image_url', image_url: { url: dataUrl } }
      ]
    }
  ];
}

/** 模型偶尔会套 ```json 围栏，统一剥掉 */
function stripCodeFences(text) {
  return String(text)
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

module.exports = {
  load,
  reset,
  fillTemplate,
  languageName,
  buildTextMessages,
  buildBatchMessages,
  buildImageMessages,
  stripCodeFences
};
