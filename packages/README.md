# Weave 包索引

这里按职责列出 `packages/*` 下的私有 npm 工作区包。点击包名查看公开用法和限制。一次运行如何跨包推进见[架构总览](../docs/README.md#4-架构总览)，修改包时参见[维护约定](AGENTS.md)。

## 按职责找包

| 职责 | 包与入口 |
| --- | --- |
| 共享类型 | [contracts](contracts/README.md) 定义客户端、Core 与拆出包共用的公开请求、响应和视图类型 |
| 工作台与本机服务 | [client](client/README.md) 展示统一画布、侧卡过程、待处理与终端，[core](core/README.md) 提供工程 API、绑定当前资源并启动或恢复运行，[http](http/README.md) 提供 Express 应用、REST 路由、终端事件与 SSE 传输 |
| 工程目录与本机状态 | [projects](projects/README.md) 读写 `.weave/` 清单、单份当前资源、公开运行镜像、模板与本机最近列表/凭据 |
| 工程终端 | [terminal](terminal/README.md) 管理按工程与用户会话归属的交互终端、输出回滚游标与进程树清理 |
| 受审交付与规格导出 | [delivery](delivery/README.md) 核验受审 Git 结果、读取受审文件并登记与导出规格文档 |
| 图与业务流程 | [workflow](workflow/README.md) 判断依赖、调度节点和子图，[workflow-modules](workflow-modules/README.md) 管理讨论、任务计划、工作树和审查 |
| 节点执行与宿主 | [runtime](runtime/README.md) 注册并执行节点处理器，提供 Agent 调用宿主、成员、记忆、图编辑与运行投影 |
| Agent 与模型 | [agent-node](agent-node/README.md) 推进单个实例的调用，[system-prompt](system-prompt/README.md) 组装系统消息，[context](context/README.md) 管理历史与预算，[llm-api](llm-api/README.md) 适配模型协议 |
| 技能与 MCP | [skill](skill/README.md) 定义技能来源、候选与解析，[skill-filesystem](skill-filesystem/README.md) 扫描、解析、监听与受管写入，[tool-skill](tool-skill/README.md) 提供按实例绑定的加载与资源读取，[mcp-client](mcp-client/README.md) 封装双传输连接、目录与调用适配，[mcp-manager](mcp-manager/README.md) 管理版本化配置、凭据、连接用途与重连 |
| 工具执行 | [tool](tool/README.md) 处理授权、批次和等待，[tool-file](tool-file/README.md) 读写文件，[tool-shell](tool-shell/README.md) 执行命令并管理进程 |
| 用户与成员交互 | [tool-ask-user](tool-ask-user/README.md) 收集用户答复，[tool-agent-manage](tool-agent-manage/README.md) 提供由宿主按权限绑定的角色和成员管理操作 |
| 存储与诊断 | [dao](dao/README.md) 在 SQLite 中保存运行状态与检查点，[log](log/README.md) 记录轨迹并脱敏 |

## 应用入口与依赖

[Web](../apps/web/README.md) 挂载 Client，[Server](../apps/server/README.md) 启动 Core 并挂载 [HTTP](http/README.md) 应用。包名采用 `@weave/<目录名>`，公开入口由各包的 `package.json` 中的 `exports` 声明。

运行时调用方向和源码依赖方向可以不同。例如，Workflow 通过宿主提供的接口保存检查点，Core 负责接入 DAO。核对导入关系时查[源码依赖表](../docs/development/architecture.md#4-包分工与源码依赖)。

## 包 README 的内容

包 README 说明职责、公开入口、必要配置和使用限制，用最小示例或可执行测试说明调用方式。涉及模型的包还要写清模型能看到的输入、可用操作和返回结果。业务流程较长时，从包 README 链接到专题，如[任务计划](workflow-modules/docs/task-planning.md)。
