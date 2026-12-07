# Third-party notices

本项目自身代码以 MIT 发布（见 `LICENSE`）。它运行在 SillyTavern 之上，与以下第三方组件存在关系：

## SillyTavern（AGPL-3.0）

- 上游：https://github.com/SillyTavern/SillyTavern
- 许可：AGPL-3.0
- 关系：本项目是**酒馆的插件/扩展**，不包含、也不分发酒馆本体。前端 `index.js` 通过
  `import ... from '../../../../script.js'` 使用酒馆在运行时导出的若干函数
  （`getRequestHeaders` / `getCharacters` / `printCharacters` / `characters` / `selectCharacterById`），
  后端 `index.mjs` 使用酒馆的服务端插件机制注册路由。
- `licenses/SillyTavern-AGPL-3.0.txt` 收录了上游许可全文，便于分发时随附。

## pngjs（MIT）

- 上游：https://github.com/pngjs/pngjs
- 用途：解 PNG，生成缩略图。**不随本项目分发**，通过 `await import('pngjs')` 使用酒馆 `node_modules` 中已有的副本。

## jpeg-js（MIT）

- 上游：https://github.com/jpeg-js/jpeg-js
- 用途：编 JPEG 缩略图。同上，**不随本项目分发**，使用酒馆已有的副本。
- 两者都取不到时，缩略图功能退化为直接返回原图，其余功能不受影响。

## 角色卡内容

本仓库**不包含任何角色卡**（`.png` / `.json`）。角色卡及其中的图片、文本、设定，权利归各自作者或权利人所有，
不在本项目许可范围。请勿在 Issue、截图或测试数据中提交他人角色卡、聊天记录或私人库内容。
