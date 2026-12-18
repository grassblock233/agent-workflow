# @weave/server

本机进程入口。负责载入环境、打开 [Core 服务](../../packages/core/README.md)、通过 [@weave/http](../../packages/http/README.md) 提供本机 API、恢复未完成运行、提供 [工作台](../web/README.md) 并响应退出信号。静态资源与 Vite 中间件也由本进程挂载。仅监听 127.0.0.1，不支持公网部署。

## 配置

根目录 `.env` 在进程启动时读取，已有环境变量优先。`PORT` 默认 3000。`WEAVE_DB` 指定 SQLite 路径，默认在根目录 data/workflows.sqlite，可用 :memory: 运行临时实例。诊断文件位于 logs。

首次建库使用 `WEAVE_PROVIDER_URL`、`WEAVE_PROTOCOL`、`DEEPSEEK_MODEL`、`WEAVE_MODEL_WINDOW`、`WEAVE_OUTPUT_LIMIT` 初始化供应商和模型。地址填写协议根地址。`WEAVE_PROTOCOL=responses` 选择 Responses，其他值使用 Chat Completions。默认模型为 `deepseek-flash`，窗口为 128,000 Token，单次输出为 65,536 Token。详见[环境示例](../../.env.example)和[预算算例](../../packages/context/README.md#预算算例)。

[资源目录](../../packages/core/src/catalog.ts)仅在以下条件同时成立时升级默认模型。当前记录未删除、版本为 1、单次输出为 8,192，其他字段及字段数量与启动默认值相符，新输出设置为 65,536。默认供应商须存在且模型校验通过。升级发布新版本，旧运行保留原绑定。修改环境变量不会覆盖其他既有资源，请通过模型库发布新值。

`DEEPSEEK_API_KEY` 只供匹配默认供应商地址和协议的连接使用。

`WEAVE_ACTIVE_RUNS`、`WEAVE_COMPUTE_NODES`、`WEAVE_MODEL_REQUESTS` 分别控制活跃运行、每根运行的计算节点和全局模型并发，默认 4、8、4。数值配置使用正安全整数。

## 运行

从根目录运行 `npm run dev`，开发模式将 Vite 中间件接在 API 后。生产模式加载 dist。先执行根目录 `npm run build` 再以 `npm start` 启动生产入口。SIGINT 和 SIGTERM 停止接收连接，关闭开发中间件并清理宿主资源。工作树和数据库保留在本机。

开发与生产默认共用同一数据库，切换模式前先停止原进程。可用 `WEAVE_DB=:memory: PORT=3100 npm run dev` 启动临时数据库实例。内存库退出后不保留运行和资源，Shell、文件写入和 Git 命令的实际效果仍保留在本机。
