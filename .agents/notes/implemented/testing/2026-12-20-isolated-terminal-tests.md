# Agent Note: 终端测试环境与回归分工

Status: implemented

## Problem

终端宿主测试只隔离了工程目录。真实交互式 Bash 沿用用户主目录，向用户的历史文件追加测试命令。工作台浏览器测试给服务进程设置了临时主目录，Shell 选择、配置目录和启动规则仍取决于开发者环境。部分回归在包内、集成或浏览器层重复验证同一行为，修改契约时需要更新多份夹具和断言。

## Decision

[隔离夹具](../../../../tests/fixtures/terminal.ts)通过 `TerminalManagerOptions` 的 `shell` 和 `env` 指定测试 Shell，跳过个人启动配置，并给子进程分配临时用户、配置及历史目录。工作台套件在进程内构造真实 `Service` 和 HTTP 服务，沿用生产构建产物。每次测试关闭会话后清理临时目录。生产终端的启动规则由[终端与 Git 清单决策](../feature/2026-12-19-terminal-host-and-git-changes.md)维护。

真实宿主层验证 PTY 与降级 Shell 的启动环境和进程行为，HTTP 层验证重启与事件流，浏览器层验证目录、键盘与会话切换。工程问答恢复留在验收场景，草稿启动与失败后新建运行留在 HTTP 集成，桥接鉴权矩阵留在服务工厂，模板升级入口的回归由组件测试负责。

## Alternatives considered

- **通过启动命令统一改写进程环境**：能覆盖整套测试的子进程，但 `TerminalManager` 的生产白名单不传递 `HISTFILE`，进程环境也无法指定 Shell 启动参数。使用现有注入点可同时固定两项，并覆盖直接运行测试文件的路径。
- **浏览器用假终端验证 UI**：可以去掉本机 Shell 依赖。真实会话仍可发现按键、传输和终端输出接线的问题，因此工作台保留真实 Shell，原生尺寸和信号断言归宿主层。

## Consequences

测试验证环境变量确实进入子进程，并检查 Bash 将命令写入夹具的历史文件。POSIX 测试依赖 Bash，原生 PTY 需要可用的 `node-pty`。尺寸与信号行为需在目标平台单独核对。若后续浏览器功能开始依赖命令行入口专有的中间件，需在服务入口测试中验证该接线，或让测试工厂支持现有终端注入。

## Verification

- `npm test` 中的[宿主测试](../../../../packages/terminal/tests/host.test.ts)观察两个宿主中的临时目录。Bash 用例检查启动脚本探针未执行并核对临时历史内容。
- `npm run build && npm run test:e2e` 中的[工作台](../../../../tests/e2e/studio.mjs)核对真实 Shell 的初始目录、键盘隔离和页签切换。验证隔离时可在外层临时 HOME 放置历史哨兵和启动脚本，运行后核对历史字节与脚本探针。
