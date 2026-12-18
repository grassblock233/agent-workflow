export const memoryGuidance = {
  id: 'memory',
  order: 330,
  render(available: ReadonlySet<string>) {
    const instructions: string[] = [];
    if (available.has('memory_read'))
      instructions.push('任务开始和重要决定前，可用 memory_read 查阅相关池，核实条目是否适用。若收到 nextOffset，按条目 ID 续读；用 skip 可查阅更早的条目。');
    if (available.has('memory_write'))
      instructions.push('用 memory_write 将已确认且值得共享的结论及时写入用途匹配的池，每条一个要点，避免重复、秘密和冗长过程。');
    if (instructions.length)
      instructions.push('记忆只在本次运行的当前图实例有效，容量有限，先写先淘汰。正式成果经工作流交付。');
    return instructions.join('');
  },
};
