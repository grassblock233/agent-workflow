# Agent Note: 用实际审查链登记多项交付

Status: implemented

## Problem

自由格式的设计可能没有验收编号。由后端抽取条目容易改变原意。根输出可以只有一段总结，也可能来自多个并行执行模块，无法据此选择可应用的提交。

## Decision

文本执行取代[逐项编号检查](../feature/2026-12-19-structured-verification-evidence.md)，保留调用内证据校验。宿主按实际连线与调用核对设计来源、团队代次、候选、审查者和判断正文。总结后复查 Git 并登记运行内交付。[仓库适配器](2026-12-18-delivery-package.md)按 ID 核对同一项的读取与应用。

## Alternatives considered

从正文中寻找 SHA 或通过字样会让普通文本获得写入权限。按首项自动选择会让用户确认的分支与实际下载或应用的对象不一致。

## Consequences

证据归属与 Git 现场可以核验。设计含义和验证覆盖程度由独立审查者判断，用户可以查看原文和证据。审查缺失或未通过时，判断为是也无法授予交付身份。

## Testing

[交付集成测试](../../../../tests/integration/team-delivery.test.ts)覆盖两轮候选、同文不同来源、整合阻塞、待核实结论和两项交付的 HTTP 查询及快进应用。
