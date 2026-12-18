/** 启动故障页所需的最小信息：阶段、稳定错误码、诊断编号与日志目录。 */
export type FaultPageInfo = {
  stage: string;
  code: string;
  diagnosticId: string;
  logDirectory: string;
};
