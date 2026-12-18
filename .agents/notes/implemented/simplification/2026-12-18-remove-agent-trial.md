# Agent Note: 移除角色库的独立试运行

Status: implemented

## Problem

角色卡片与编辑器都能绕开工作流直接执行角色。独立实例不写运行历史，却能调用真实模型、写文件或执行已授权的 Shell。只移除卡片按钮仍会留下草稿入口和可直接调用的接口。

## Decision

[Agent 节点库](../feature/2026-12-17-agent-node-library.md)保留角色管理与端口定义。客户端移除两个入口，Core 移除 `POST /projects/:id/agents/test` 与 `Service.testAgent`。角色通过工作流执行，模型连接测试独立保留。

## Alternatives considered

保留独立接口便于旧客户端验证未保存的定义，但仍需单独处理工具授权、交互等待与进程清理。旧实现为避免自动批准命令和污染历史，拒绝审批请求且不创建运行记录，无法验证工作流中的交互行为。

## Consequences

旧客户端无法再提交独立请求。验证角色要先保存并运行工作流，结果进入工作流历史。[画布记忆池](../feature/2026-12-18-frame-memory-pools.md)与动态执行沿用工作流的连线和授权规则，模块库的操作范围不变。
