# 第三方组件与许可声明

本项目包含或依赖以下第三方组件。随安装包分发时，本文件必须一并提供。

## 直接依赖

### Electron
- 版本：45.4.1
- 许可：MIT
- 项目主页：https://www.electronjs.org/
- 说明：桌面端运行时，内含 Chromium 与 Node.js。完整的 Chromium/Node 许可文本随安装包内的
  `LICENSE.electron.txt` 与 `LICENSES.chromium.html` 分发。

### electron-builder
- 版本：25.x
- 许可：MIT
- 用途：构建期工具，不随产物分发。

### uiohook-napi
- 版本：1.5.4
- 许可：MIT
- 项目主页：https://github.com/SnosMe/uiohook-napi
- 用途：桌面端全局鼠标事件（仅用于判断"用户刚松开左键"，不记录点击内容、不监听键盘）。

### libuiohook（随 uiohook-napi 静态编译）
- 许可：**GNU Lesser General Public License v3.0（LGPL-3.0）**
- 项目主页：https://github.com/kwhat/libuiohook
- 说明：uiohook-napi 将 libuiohook 静态编译为原生模块
  （`node_modules/uiohook-napi/prebuilds/win32-x64/node.napi.node`）。

### node-gyp-build
- 许可：MIT
- 用途：原生模块加载器。

## LGPL-3.0 合规说明

libuiohook 以 LGPL-3.0 授权。本项目对其为**静态链接**（编译进原生模块），因此履行以下义务：

1. **声明**：本文件即对使用该库及其许可证的显著声明，随安装包与源码仓库一同分发。
2. **可替换性**：libuiohook 的完整源码随 `uiohook-napi` 包一同分发，位于
   `node_modules/uiohook-napi/libuiohook/`（含 `COPYING.md` 与 `COPYING.LESSER.md`）。
   用户可以修改该库并重新编译 `uiohook-napi`，替换
   `prebuilds/win32-x64/node.napi.node`，从而使用修改后的版本。
   构建方法参见 `uiohook-napi/binding.gyp`。
3. **不附加限制**：本项目不对 libuiohook 本身施加任何额外许可限制。

如需在无 LGPL 依赖的前提下分发，可移除 `uiohook-napi`：桌面端划词将退化为
"仅快捷键触发"模式（仍可通过 `Ctrl+Shift+T` 取词），其余功能不受影响。

## 图标

`build/icon.png`、`build/icon.ico`、`build/tray.png`、`extension/icon.png` 为本项目自有资源。
