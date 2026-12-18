import type { Graph } from '@weave/core/public';

/** Keep the server path intact for navigation, even when the visible message is translated. */
export function describeValidation(message: string, root: Graph, saved = false) {
  const match = /^(root(?:\/\S+)*) MISSING_REQUIRED_INPUT ([^.\s]+)\.(\S+)$/.exec(message);
  if (!match) return message;
  const [, path, id, port] = match;
  let graph: Graph | undefined = root;
  for (const part of path.split('/').slice(1)) {
    graph = graph?.nodes.find((n) => n.id === part && n.type === 'subgraph')?.config.graph as
      Graph | undefined;
  }
  const node = graph?.nodes.find((n) => n.id === id);
  const name = node?.label || (node?.type === 'end' ? '出口' : id);
  const source = saved ? '已保存的工作流' : '当前草稿';
  return source + '中，“' + name + '”的必填端口 ' + port + ' 缺少输入。请连接端口并保存工作流。';
}
