export const fileGuidance = {
  id: 'files',
  order: 300,
  render(available: ReadonlySet<string>) {
    const instructions: string[] = [];
    if (available.has('glob') || available.has('grep')) instructions.push('先定位与任务相关的文件和内容。搜索默认从工作目录开始，可用 path 指定外部目录。');
    if (available.has('read_file')) instructions.push('read_file 可读取工作目录外的文件，相对路径以本次工作目录为基准，优先沿用查找结果中的路径。工作树与原工程目录可能不同。续读时保持文件版本一致。');
    if (available.has('apply_patch') || available.has('write_file'))
      instructions.push('仅可写入本次工作目录内的文件。改动前确认现有内容和目标路径，保留用户的改动，写入后核对实际结果。');
    if (available.has('apply_patch')) instructions.push('对局部修改使用 apply_patch。');
    return instructions.join('');
  },
};
