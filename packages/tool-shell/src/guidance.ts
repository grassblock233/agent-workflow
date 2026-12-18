export const shellGuidance = {
  id: 'shell',
  order: 310,
  render(available: ReadonlySet<string>) {
    const instructions: string[] = [];
    if (available.has('shell')) instructions.push('执行命令前确认工作目录和目标，执行后核对退出码与实际结果。');
    if (available.has('shell_stop')) instructions.push('工作完成后用 shell_stop 停止已不需要的后台进程。');
    return instructions.join('');
  },
};
