import type { Catalog, MissingDependency } from '@weave/contracts';
import { cleanErrorMessage, missingKindLabel, type ProjectPageView } from './logic';

export type RepairTarget = { providerId?: string; toolTab?: 'skills' | 'mcp' };
export type DependencyRepair = {
  title: string;
  detail: string;
  label: string;
  page: ProjectPageView;
  target?: RepairTarget;
};

const capabilityReasons: Record<string, string> = {
  SKILL_NOT_FOUND: '请导入缺少的技能或更正角色绑定。',
  SKILL_DISABLED: '技能已停用，请核对后启用。',
  SKILL_NOT_MODEL_INVOCABLE: '技能不允许模型自动调用，请调整角色的调用方式。',
  SKILL_NOT_USER_INVOCABLE: '技能不允许手动调用，请调整角色的调用方式。',
  MCP_SERVER_NOT_BOUND: '请为工程绑定相应的 MCP 服务。',
  MCP_SERVER_NOT_FOUND: '找不到服务，请检查本机连接与工程绑定。',
  TARGET_CHANGED: '服务的连接目标已变化，请核对新目标和工程授权。',
  MCP_DISABLED: '服务已停用，请检查本机连接。',
  MCP_FORBIDDEN: '当前授权不允许调用，请核对工具和授权范围。',
  MCP_TOOL_NOT_FOUND: '服务未提供该工具，请检查工具目录和角色绑定。',
  MCP_CREDENTIALS_MISSING: '请在 MCP 服务中设置缺少的凭据。',
};

export function dependencyRepair(item: MissingDependency, catalog?: Catalog): DependencyRepair {
  const { id, kind, reason } = item;
  const code = reason.split(/[\s:]/, 1)[0];
  const roleId = item.roleId || (kind === 'model' ? cleanErrorMessage(reason) : '');
  const role = roleId ? '角色「' + roleId + '」 · ' : '';
  if (
    kind === 'skill' ||
    kind === 'mcp' ||
    kind === 'mcpTool' ||
    (kind === 'credential' &&
      (item.type === 'capability' || code.startsWith('MCP_') || id.startsWith('mcp:')))
  ) {
    const skill = kind === 'skill';
    return {
      title: missingKindLabel(kind) + '「' + id + '」不可用',
      detail: role + (capabilityReasons[code] ?? '请检查能力库中的配置与授权。'),
      label: skill ? '查看技能' : '查看 MCP 服务',
      page: 'tools',
      target: { toolTab: skill ? 'skills' : 'mcp' },
    };
  }
  if (kind === 'credential') {
    const provider = catalog?.providers.find((p) => p.id === id);
    const modelId = cleanErrorMessage(reason);
    const model = catalog?.models.find((m) => m.id === modelId);
    const name = provider?.value.name || (id === 'default' ? '默认供应商' : id);
    return {
      title: name + ' 缺少 API 密钥',
      detail:
        (model ? '模型「' + model.value.name + '」' : '当前供应商') + '缺少凭据，请在模型配置中设置 API 密钥。',
      page: 'models',
      label: provider ? '设置凭据' : '前往模型配置',
      target: { providerId: id },
    };
  }
  if (kind === 'model' || kind === 'tool') {
    const name = (kind === 'model' && catalog?.models.find((m) => m.id === id)?.value.name) || id;
    const detail =
      code === 'PROVIDER_NOT_FOUND'
        ? '模型引用的供应商不存在，请重新选择供应商。'
        : code === 'MODEL_TOOLS_UNSUPPORTED' || kind === 'tool'
          ? '请检查模型是否支持所需工具。'
          : '请添加缺少的模型，或为工程和角色选择可用模型。';
    return {
      title: missingKindLabel(kind) + '「' + name + '」不可用',
      detail: role + detail,
      page: 'models',
      label: '前往模型配置',
    };
  }
  if (kind === 'agent')
    return {
      title: '找不到角色「' + id + '」',
      detail: '请恢复该角色或调整工作流中的角色引用。',
      page: 'agents',
      label: '前往 Agent 节点库',
    };
  if (kind === 'module')
    return {
      title: '找不到模块「' + id + '」',
      detail: '请恢复该模块或调整工作流中的模块引用。',
      page: 'modules',
      label: '前往模块库',
    };
  return {
    title: missingKindLabel(kind) + '「' + id + '」不可用',
    detail: kind === 'git' ? '请检查工程的 Git 仓库和首次提交。' : '请检查工程路径与引用的文件。',
    page: 'settings',
    label: '查看工程设置',
  };
}
