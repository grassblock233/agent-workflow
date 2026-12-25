# Agent Note: 移除附加目录授权

Status: implemented

## Problem

工程设置中的目录列表允许文件工具和运行附件访问工程外的路径。只去掉编辑入口，旧工作区和运行快照中的授权仍可能生效，用户也无法在界面中撤销。

## Decision

[工作区授权](../feature/2026-12-18-workspace-grants-settings.md)保留工具策略和写入开关。工作区发布时忽略旧字段 `roots`，运行附件按工作区真实路径校验，独立节点和文件写入仍限于当前工作目录。[Agent 外部读取](../feature/2026-12-25-agent-external-read.md)不依赖目录列表。独立 Git 工作树继续使用自己的工作目录。[工程迁移](../architecture/2026-12-17-project-directory-model.md)仍重置工具策略。

## Alternatives considered

目录选择器能避免手写 JSON，但仍需处理多个授权目录重叠时的权限优先级，以及运行恢复时的授权变化。移除整项能力后，界面和执行逻辑共用一个目录范围。

## Consequences

历史记录无需重写。工程外的附件要先放入工程，工程内曾单独设为只读的子目录改为继承工作区写入开关。Shell 仍按独立策略在本机执行，文件工具的目录限制不约束它。
