import { APP_URL } from './app-protocol';

/**
 * 主进程记录的窗口路由。格式与客户端 `#project/<id>/...` 保持一致，
 * 只保存主进程用于窗口表、重复启动和通知点击所需的字段。
 */
export type WindowRoute =
  | { screen: 'welcome' }
  | {
      screen: 'project';
      projectId: string;
      workflowId?: string;
      view?: 'workflow' | 'run' | 'models' | 'agents' | 'tools' | 'modules' | 'templates' | 'runs' | 'settings';
      runId?: string;
    };

const VIEWS = new Set(['models', 'agents', 'tools', 'modules', 'templates', 'runs', 'settings']);

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseWindowRoute(hash: string): WindowRoute {
  const raw = (hash.startsWith('#') ? hash.slice(1) : hash).replace(/^\/+/, '');
  if (!raw || raw === 'welcome') return { screen: 'welcome' };
  const parts = raw.split('/');
  if (parts[0] !== 'project' || !parts[1]) return { screen: 'welcome' };
  const projectId = decode(parts[1]);
  if (parts[2] === 'run' && parts[3])
    return { screen: 'project', projectId, view: 'run', runId: decode(parts[3]) };
  if (parts[2] === 'workflow' && parts[3])
    return { screen: 'project', projectId, workflowId: decode(parts[3]), view: 'workflow' };
  if (parts[2] && VIEWS.has(parts[2]))
    return {
      screen: 'project',
      projectId,
      view: parts[2] as 'models' | 'agents' | 'tools' | 'modules' | 'templates' | 'runs' | 'settings',
    };
  return { screen: 'project', projectId, view: 'workflow' };
}

export function projectPathHash(projectId: string, workflowId?: string): string {
  const base = 'project/' + encodeURIComponent(projectId);
  return workflowId ? base + '/workflow/' + encodeURIComponent(workflowId) : base;
}

export function projectRunHash(projectId: string, runId: string): string {
  return (
    'project/' + encodeURIComponent(projectId) + '/run/' + encodeURIComponent(runId)
  );
}

export function windowRouteHash(route: WindowRoute): string {
  if (route.screen === 'welcome') return '';
  if (route.view === 'run' && route.runId) return projectRunHash(route.projectId, route.runId);
  if (route.view && route.view !== 'workflow') {
    return 'project/' + encodeURIComponent(route.projectId) + '/' + route.view;
  }
  return projectPathHash(route.projectId, route.workflowId);
}

/** 固定来源根地址加 hash；欢迎页不带 hash。 */
export function windowRouteUrl(route: WindowRoute): string {
  const hash = windowRouteHash(route);
  return hash ? APP_URL + '#' + hash : APP_URL;
}

export function routeFromAppUrl(url: string): WindowRoute {
  try {
    const parsed = new URL(url);
    return parseWindowRoute(parsed.hash);
  } catch {
    return { screen: 'welcome' };
  }
}

export function routeProjectId(route: WindowRoute): string | undefined {
  return route.screen === 'project' ? route.projectId : undefined;
}
