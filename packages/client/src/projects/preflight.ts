export function preflightError(result: { valid: boolean; issues?: { nodeId: string; message: string }[] }) {
  if (result.valid) return '';
  const issues = result.issues ?? [];
  const first = issues[0];
  return '运行前检查未通过 · ' + (first ? first.nodeId + '：' + first.message : '请检查节点配置和必填输入')
    + (issues.length > 1 ? '（共 ' + issues.length + ' 项）' : '');
}
