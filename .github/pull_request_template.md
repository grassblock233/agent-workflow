<!-- 标题需遵循 CONTRIBUTING.md 中的 type(scope) : subject 格式，scope 可省略 -->

## 变更说明

<!-- 解决什么问题？改动前后有什么区别？如有关联 Issue，请附编号 -->

## 影响范围

<!-- 列出受影响的模块、API变更等 -->

## 验证结果

<!-- 勾选已通过的检查。说明失败、跳过或未执行的原因。前端界面改动必须附上截图-->

- [ ] `npm run check` 类型检查
- [ ] `npm test` 运行测试
- [ ] `npm run dev` 启动后手动验证 WebUI 相应功能是否正常
- [ ] e2e测试（`npm run build` 后运行 `npm run test:e2e`）
- [ ] `npm run test:desktop` 桌面测试（可选，仅Linux系统需要）


## 文档与决策笔记

<!-- 按 docs/AGENTS.md 的「随代码同步」流程检查，检查文档 -->

- [ ] 重要改动已在 `.agents/notes/` 更新或新增决策笔记
- [ ] `npm run verify-notes` 已通过
