export type AgentToolGroup = {
  id: string;
  label: string;
  tools: string[];
};

/** UI tool groups mirror the tool names stored in AgentDefinition.tools. */
export const AGENT_TOOL_GROUPS: AgentToolGroup[] = [
  {
    id: 'read',
    label: '读取文件',
    tools: ['read_file'],
  },
  {
    id: 'search',
    label: '搜索文件',
    tools: ['glob', 'grep'],
  },
  {
    id: 'create',
    label: '创建文件',
    tools: ['write_file'],
  },
  {
    id: 'patch',
    label: '修改文件',
    tools: ['apply_patch'],
  },
  {
    id: 'shell',
    label: 'Shell 命令',
    tools: ['shell', 'shell_stop'],
  },
  {
    id: 'ask',
    label: '用户提问',
    tools: ['ask_user'],
  },
];
