# 主持式讨论

[讨论处理器](../src/multi-agent-debate/index.ts)为每场讨论保存主持人、议题、参与者、已公开发言和用户裁决。主持人用 `create_topic` 建立议题，`create_participant` 邀请不同职责的参与者，`select_speaker` 指定议题、发言人和问题。

## 公开消息与私有历史

发言者读取输入材料、本题问题、用户决定、已完成议题结论和本题尚未读过的公开发言。每名参与者保存独立游标与私有上下文。公开流只显示被点名者的回复正文。模型推理、工具参数和其他参与者的私有历史不进入公开发言。

## 议题何时结束

有效发言达到人数要求且已经收敛时，主持人调用 `finish_topic` 记录结论。末轮仍有分歧时，提交选项和影响，等用户裁决后再总结。全部议题完成后用 `finish_discussion` 记录简短结论，最终消息输出完整正文。恢复时使用原调用和已保存的决定。见[上下文测试](../../../tests/integration/context-inputs.test.ts)与[公开流测试](../../../tests/integration/public-speech.test.ts)。
