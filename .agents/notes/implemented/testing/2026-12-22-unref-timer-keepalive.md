# Agent Note: 用 ref 保活定时器让 unref 超时在 node:test 下仍能触发

Status: implemented

## Problem

桌面与服务器生产代码对超时/轮询定时器调用 `unref()`，这是刻意为之——避免残留定时器阻塞进程退出，清理由 `dispose`/`clearTimeout` 显式承担。但 `node:test` 在没有 ref 句柄时会提前判定事件循环已结束，报告 `Promise resolution is still pending but the event loop has already resolved`，使 `draft-coordinator`、`tray` 与 `factory` 的单元测试被 `cancelledByParent` 连锁取消。生产行为正确，问题出在测试运行环境缺少生产环境里由窗口、套接字等提供的保活句柄。

## Decision

在三个受影响的测试文件（[draft-coordinator](../../../../apps/desktop/tests/draft-coordinator.test.ts)、[tray](../../../../apps/desktop/tests/tray.test.ts)、[factory](../../../../apps/server/tests/factory.test.ts)）顶部挂一个 `setInterval(() => {}, 60_000)` 的 ref 保活定时器，并用 `after(() => clearInterval(keepAlive))` 在文件测试结束后清理。这样生产代码的 `unref()` 语义不变，超时在测试里也能正常触发，测试结束后进程能正常退出。

## Alternatives considered

- 移除生产代码里的 `unref()`：能让测试通过，但会改变 Electron/服务器关闭路径的行为——残留定时器可能拖住进程退出，属于为迁就测试而改生产。
- 逐条测试内嵌保活：更局部但重复，且需要为每个依赖超时的测试维护开关；文件级 `after` 清理更简洁。
- 使用 `node:test` 的 mock timers：能精确控制时间，但需要重写这些测试的超时断言结构，侵入面更大。

## Consequences

- **收益**：`draft-coordinator`、`tray`、`factory` 的 12 个单元测试恢复通过，`npm test` 的 cancelled 计数归零，生产代码的 `unref()` 语义保持不变。
- **代价与已知上限**：保活定时器是测试专用脚手架，若未来有人误以为它与生产行为相关而删除，超时相关测试会再次失败；注释已就地说明其用途。

## Verification

`node --import tsx --test apps/desktop/tests/draft-coordinator.test.ts apps/desktop/tests/tray.test.ts apps/server/tests/factory.test.ts` 共 20 个测试全部通过，无 cancelled。
