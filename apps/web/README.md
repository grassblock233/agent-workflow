# @weave/web

浏览器入口通过 React DOM 挂载 [@weave/client](../../packages/client/README.md)。HTML 定义页面语言、视口和工作台挂载点。

根目录的 Vite 配置以此应用为根，生产资源输出到仓库的 `dist/`。开发和生产服务均由 [@weave/server](../server/README.md) 启动。执行 `npm run build` 验证入口、样式和资源打包。

## 浏览器入口与调试

[页面](index.html)支持浅色和深色原生控件。[入口脚本](src/index.tsx)将客户端挂到 `#root`，[主题样式](../../packages/client/src/theme/tokens.css)通过 `prefers-color-scheme` 跟随系统配色。客户端路由使用 URL 片段，刷新工作台或运行深链接仍请求同一份 HTML。

从仓库根目录执行 `npm run dev`，打开终端打印的回环地址。验证生产入口时先执行 `npm run build`，再执行 `npm start`。页面、字体、REST 和 SSE 都由同一服务提供。直接双击构建目录中的 HTML 无法建立本机会话。

若页面空白，先检查挂载点和构建资源是否加载，再检查会话与资源目录请求。出现单个图标缺失时见[图标排障](../../docs/reference/icons.md#3-字体加载与排障)，运行内容更新异常时见[订阅和重连](../../docs/reference/browser-sync.md#3-运行断线与阅读位置)。
