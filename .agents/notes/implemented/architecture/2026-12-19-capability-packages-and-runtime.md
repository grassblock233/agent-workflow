# Agent Note: 技能与 MCP 的包边界和按步骤能力绑定

Status: implemented

## Problem

角色需要按需加载技能正文和远端 MCP 工具，而工具集合会随实例已加载状态变化。若把技能、MCP 连接和凭据都放进角色文件或通用工具注册表，运行会跨机器携带本机命令，远端工具会在授权前暴露给模型，重启后也无法证明同一批工具定义。直接在所有角色上静态加入 MCP 工具还会让长目录占用首轮上下文。

## Decision

按职责拆成五个包：[@weave/skill](../../../../packages/skill/README.md) 合并来源与候选、解析元数据，不访问文件系统；[@weave/skill-filesystem](../../../../packages/skill-filesystem/README.md) 负责受限目录扫描、安全 YAML、确定性快照、监听和受管写入；[@weave/tool-skill](../../../../packages/tool-skill/README.md) 把实例已绑定的固定技能暴露为加载与资源读取工具；[@weave/mcp-client](../../../../packages/mcp-client/README.md) 封装官方 SDK 的双传输、分页发现、结果转换和错误分类；[@weave/mcp-manager](../../../../packages/mcp-manager/README.md) 管理版本化配置、凭据引用、连接用途、重连和清理阻塞。依赖方向保持从通用工具到具体适配器，包索引见[包说明](../../../../packages/README.md)。

[Core 能力适配器](../../../../packages/core/src/capabilities.ts) 装配注册表、文件提供方、管理器和凭据解析，向 [Runtime](../../../../packages/runtime/src/capabilities.ts) 注入窄的 `CapabilityHost`（`prepare`、`tools`、`visible`、`policy`、`release`）。角色定义只保存来源键、模式、工具选择和必需性；本机服务配置与凭据留在本机状态，工程工作区保存技能禁用、服务别名绑定、工具授权和只读例外。连接、取消信号和活动租约不序列化。

[Agent Node](../../../../packages/agent-node/src/index.ts) 在业务步骤前通过 `Bindings.toolNames` 取得该步额外工具名并写入 `Step.toolNames`，恢复未结批次时按原映射重建同一批工具；新步骤重新按实例的已加载集合计算。工程与全局角色保存时 `tools`、`optionalTools` 只接受内置工具名；内联定义的 `optionalTools` 在 Runtime 绑定前过滤 `skill`、`read_skill_resource` 与 `mcp__*`。能力工具只能由宿主按实例状态加入，`optionalTools` 不能借全局工具注册表提前暴露未加载的 MCP 工具或技能工具。实例状态保存已加载技能、目录摘要和固定内容，旧检查点没有能力字段时按空集合读取。首轮按模式暴露 `skill`、`read_skill_resource`、`mcp__<别名>__load_tools` 或直接工具，加载成功后才在下一轮出现正文或完整工具定义。固定加载和显式选择的技能以带来源和摘要的固定材料交付，其余通过只读工具按需获取。

运行在开始阶段生成固定的能力快照（固定技能正文、文件清单、可读资源、MCP 目录与工具摘要、目标指纹、凭据版本、只读例外和逐工具授权上限）；角色实例从该快照准备，编辑后的目录、新放宽的授权或新例外只影响新运行，尚未创建的实例仍使用运行开始时的内容与上限。业务调用前仍会核对当前配置、绑定和授权，当前值只能更严格；运行已有快照时，缺失或目标不符的绑定不回退到实时目录和授权。已创建实例的已加载集合各自独立。动态成员、运行时图编辑新增/替换的 Agent 以及编排者生成的执行子图都以管理者绑定的技能与服务工具集合为上限，越界必需能力返回 `CAPABILITY_ESCALATION`；已加载集合不继承。本机连接生命周期由管理器管理，Core 在成员释放或运行结束时释放引用。提示词预览复用同一来源与授权判断，列出首轮工具、固定技能正文、缺失原因，并使用与运行时一致的 MCP 工具名。测试覆盖见[能力集成测试](../../../../tests/integration/capabilities.test.ts)、[能力边界测试](../../../../tests/integration/capability-boundaries.test.ts)与各包测试。

## Alternatives considered

- 在角色文件里直接保存技能正文或 MCP 命令：工程会被复制到另一台机器，可能触发本机命令和携带凭据；改为只保存逻辑引用，本机配置和授权另存。
- 把所有远端工具始终放入角色工具列表：实现最接近静态工具，但目录和未授权工具会进入首轮上下文与模型可见范围；改为按步骤可见并在加载或直接模式下绑定。
- 让 Runtime 直接依赖 Core、SQLite 或文件系统：会破坏现有依赖方向和宿主复用；改为 Core 注入窄接口，Runtime 只管理实例状态与调度。
- 恢复批次时重新计算可见工具：服务升级或加载状态变化会让同一工具调用换定义；改为持久化 `Step.toolNames` 并沿用它。
- 在上下文中长期缓存技能正文：正文会绕过固定版本和压缩规则；改为实例状态保存固定快照，正文按模式交付或通过加载工具读取。

## Consequences

角色文件可跨机器移动但需要重新绑定本机服务与授权；能力缺失以 `ProjectInfo.missing` 和运行预检呈现。动态工具使首轮上下文较小，未加载工具需要额外一次加载调用，审批与重启仍沿原工具映射。新增 MCP 服务需要维护本机配置和工程绑定，删除或改目标会失效旧授权。旧检查点没有能力字段时按空能力读取，不会获得新工具。
