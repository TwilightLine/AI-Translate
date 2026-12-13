'use strict';

/**
 * 测试入口。
 *
 * 直接 require 各个测试文件，由 node:test 在事件循环末尾统一执行。
 * 不依赖 `node --test <dir>`（部分环境/版本对目录参数与 glob 支持不一致），
 * 保证在 Windows 的 cmd / PowerShell / Git Bash 下都能 `npm test`。
 */

require('./unit/provider.test.js');
require('./unit/cache.test.js');
require('./unit/config.test.js');
require('./unit/coord.test.js');
require('./unit/translator.test.js');
require('./unit/normalize.test.js');
require('./unit/bubble-position.test.js');
require('./integration/server.test.js');
require('./unit/page.test.js');
require('./unit/privacy.test.js');
