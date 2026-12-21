import type { Block, Reply, Request } from '@weave/llm-api';
import { answer } from './model';

export type TeamConsultData = {
  team: { id: string; generation: number; status: string; wakes: number };
  owner: string;
  user: string;
  members: { name: string; id: string; status: string; template: string; model?: string }[];
  tasks: {
    id: string;
    title: string;
    revision: number;
    owner?: string;
    member: string;
    depends: string[];
    sha?: string;
    blocker?: string;
    wait?: string;
    [key: string]: unknown;
  }[];
  worktrees: { id: string; writer?: string; reason?: string; team?: string }[];
};

export type TeamDriverConfig = {
  /** 计划工具调用；generation 从 1 开始。 */
  plan: (generation: number, r: Request) => Block[] | Reply | Promise<Block[] | Reply>;
  planText?: string;
  /** 协调调用工具调用。 */
  consult: (data: TeamConsultData, r: Request) => Block[] | Reply | Promise<Block[] | Reply>;
  consultText?: string;
  /** 协调调用工具调用后的模型响应，可检查或继续调用工具。 */
  consultAfter?: (r: Request) => Reply | Promise<Reply>;
  /** 成员协调调用：step 0 为首次模型请求，step 1 为工具调用后的请求。 */
  wake: (member: string, step: number, r: Request) => Reply | Promise<Reply>;
  /** 成员工作调用：step 按该任务与负责人累计。 */
  work: (task: TeamConsultData['tasks'][number], step: number, r: Request) => Reply | Promise<Reply>;
  summary?: (r: Request) => Reply | Promise<Reply>;
  judge?: (r: Request) => Reply | Promise<Reply>;
};

type ToolResultBlock = {
  type: 'tool-result';
  callId: string;
  status: 'success' | 'error';
  content: string;
};
function textOf(block: unknown) {
  const value = block as { type?: string; text?: string } | undefined;
  return value?.type === 'text' && typeof value.text === 'string' ? value.text : '';
}
function toolResultBlocks(r: Request): ToolResultBlock[] {
  return r.messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.filter((block): block is ToolResultBlock => block?.type === 'tool-result')
      : [],
  );
}
function promptWith(r: Request, marker: string) {
  for (let i = r.messages.length - 1; i >= 0; i--) {
    const message = r.messages[i]!;
    if (!Array.isArray(message.content)) continue;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const text = textOf(message.content[j]);
      if (text.includes(marker)) return text;
    }
  }
  return '';
}

/**
 * 为自主认领流程提供按调用类型分派的确定性模型脚本。
 * 识别依据来自调用任务文本中的稳定标记，而不是请求次序；便于并发与等待后重试。
 */
export function teamDriver(config: TeamDriverConfig) {
  let planGeneration = 0;
  const workSteps = new Map<string, number>();
  const wakeSteps = new Map<string, number>();
  async function driver(r: Request): Promise<Reply> {
    const history = JSON.stringify(r.messages);
    const last = r.messages.at(-1)?.content[0] as { type?: string } | undefined;
    const isToolResult = last?.type === 'tool-result';
    if (history.includes('你是工作流判断器'))
      return config.judge ? config.judge(r) : answer('{"result":true}');
    // 实例上下文会保留之前调用的消息，按最近出现的提示标记判断当前调用类型。
    const kinds = [
      ['summary', '仅总结任务'],
      ['work', '按已认领任务执行'],
      ['wake', '这是协调调用'],
      ['consult', 'worktrees\\":'],
      ['plan', '当前草稿与可复用候选'],
    ] as const;
    let kind: (typeof kinds)[number][0] = 'plan';
    let position = -1;
    for (const [name, marker] of kinds) {
      const index = history.lastIndexOf(marker);
      if (index > position) {
        kind = name;
        position = index;
      }
    }
    if (kind === 'summary')
      return config.summary ? config.summary(r) : answer('总结');
    if (kind === 'work') {
      const text = promptWith(r, '按已认领任务执行');
      const task = JSON.parse(text.split('\n').at(-1)!) as TeamConsultData['tasks'][number];
      const key = task.id + ':' + (task.owner ?? '');
      const step = workSteps.get(key) ?? 0;
      workSteps.set(key, step + 1);
      return config.work(task, step, r);
    }
    if (kind === 'wake') {
      // 只从收到的消息文本识别成员，避免把成员自己发出的消息参数误认为收件地址。
      const received = r.messages
        .flatMap((message) =>
          Array.isArray(message.content)
            ? message.content
                .filter((block): block is { type: 'text'; text: string } => block?.type === 'text')
                .map((block) => block.text)
            : [],
        )
        .join('\n');
      let member = ['A', 'B', 'C', 'D', 'E'].find((name) => received.includes('@' + name));
      if (!member) {
        // 由用户消息唤醒时没有成员通知正文；用提示中的目录与当前运行状态定位唯一成员。
        const running = wakeDirectory(r).members.filter((item) => item.status === 'running');
        if (running.length === 1) member = running[0]!.name;
      }
      if (!member) throw Error('UNKNOWN_WAKE_MEMBER ' + received.slice(-400));
      let step = 0;
      if (isToolResult) {
        step = wakeSteps.get(member) ?? 1;
        wakeSteps.set(member, step + 1);
      } else {
        wakeSteps.set(member, 1);
      }
      return config.wake(member, step, r);
    }
    if (kind === 'plan') {
      if (isToolResult) return answer(config.planText ?? '计划');
      planGeneration += 1;
      const result = await config.plan(planGeneration, r);
      return Array.isArray(result) ? answer('', ...result) : result;
    }
    if (kind === 'consult') {
      if (isToolResult)
        return config.consultAfter ? config.consultAfter(r) : answer(config.consultText ?? '已协调');
      const text = promptWith(r, '"worktrees":');
      const data = JSON.parse(text.split('\n').at(-1)!) as TeamConsultData;
      const result = await config.consult(data, r);
      return Array.isArray(result) ? answer('', ...result) : result;
    }
    throw Error('UNEXPECTED_MODEL_CALL ' + history.slice(-400));
  }
  return driver;
}

/** 从协调调用提示中读取成员地址，便于脚本化成员间发信。 */
export function wakeDirectory(r: Request) {
  const text = promptWith(r, '可用地址');
  return JSON.parse(text.slice(text.indexOf('可用地址 ') + '可用地址 '.length)) as {
    owner: string;
    user: string;
    members: { name: string; id: string; status: string; template: string }[];
  };
}
export function toolResults(r: Request) {
  return toolResultBlocks(r).map((block) => {
    try {
      return JSON.parse(block.content) as { code?: string; status?: string; [key: string]: unknown };
    } catch {
      return { content: block.content } as { code?: string; content: string };
    }
  });
}
