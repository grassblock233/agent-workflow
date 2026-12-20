import type { Graph } from '@weave/contracts';
import { describeProjectError } from '../projects/logic';

const messages = new Map(Object.entries({
  INVALID_ENDPOINTS: '请保留一个出口。工作流最多允许一个入口，组合模块需要一个入口。',
  SUBGRAPH_EXIT_SHAPE: '多个出口的端口不一致。请检查各出口的端口名称、类型和必填设置。',
  INVALID_GRAPH: '画布结构无效，请检查节点和连线。',
  INVALID_NODE: '节点配置无效，请检查节点类型和标识是否重复。',
  INVALID_PORTS: '端口配置无效，请检查端口名称和类型。',
  INVALID_PORT: '端口不存在或类型不匹配，请检查端口配置和连线。',
  UNDECLARED_PORT: '配置引用了不存在的端口，请重新选择端口。',
  INVALID_EDGE: '连线无效，请检查起点和终点，并重新连接。',
  DUPLICATE_EDGE: '这条连线已存在，请删除重复连线。',
  MULTIPLE_SOURCES: '同一输入端口连接了多个来源，请只保留一条输入连线。',
  INVALID_BRANCH: '分支连线无效，请检查分支出口和条件设置。',
  INVALID_PREDICATE: '条件表达式无效，请检查运算符和比较值。',
  INVALID_FEEDBACK: '反馈连线无效，请检查回连目标和端口映射。',
  FEEDBACK_INPUT: '反馈连线缺少必填输入，请检查端口映射。',
  CYCLE: '连线形成了循环，请断开环路或使用反馈连线。',
  UNREACHABLE: '有节点无法从起点到达，请补齐连线或删除无用节点。',
  INVALID_MEMORY_EDGE: '记忆授权连线无效，请连接记忆池和智能体的记忆端口。',
  DUPLICATE_MEMORY_EDGE: '该智能体已连接此记忆池，请勿重复授权。',
  DUPLICATE_MEMORY_NAME: '记忆池名称重复，请修改名称。',
  INVALID_MEMORY_NAME: '请填写记忆池名称。',
  INVALID_MEMORY_CAPACITY: '记忆池容量无效，请检查容量设置。',
  INVALID_JSON: '配置格式有误，请检查括号、引号和逗号。',
}));

/** 保留已有的中文说明。未识别的服务端错误也不直接播报英文。 */
export function describeEditorError(message: string, graph: Graph) {
  if (/^root[ /]/.test(message)) return describeValidation(message, graph);
  const known = messages.get(message.split(' ')[0]);
  if (known) return known;
  const detail = describeProjectError(new Error(message), 'save');
  return /[\u4e00-\u9fff]/.test(detail) && !/（[A-Z_0-9]+）$/.test(detail)
    ? detail
    : '操作未完成，请检查节点配置和连线后重试。';
}

/** Keep the server path intact for navigation, even when the visible message is translated. */
export function describeValidation(message: string, root: Graph, saved = false) {
  const match = /^(root(?:\/\S+)*) MISSING_REQUIRED_INPUT ([^.\s]+)\.(\S+)$/.exec(message);
  if (!match) {
    if (!/^root[ /]/.test(message)) return message;
    const [, ...parts] = message.split(/\s+/);
    const code = parts.find((part) => messages.has(part));
    if (code) return messages.get(code)!;
    return '画布校验未通过，请检查节点配置、必填端口和连线。';
  }
  const [, path, id, port] = match;
  let graph: Graph | undefined = root;
  for (const part of path.split('/').slice(1)) {
    graph = graph?.nodes.find((n) => n.id === part && n.type === 'subgraph')?.config.graph as
      Graph | undefined;
  }
  const node = graph?.nodes.find((n) => n.id === id);
  const name = node?.label || (node?.type === 'end' ? '出口' : id);
  const source = saved ? '已保存的工作流' : '当前草稿';
  return source + '中，“' + name + '”的必填端口 ' + port + ' 缺少输入。请连接端口并保存。';
}
