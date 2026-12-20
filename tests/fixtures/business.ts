import { emptyRepository } from './git';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Service, defaultGrants, type Options } from '@weave/core';
import type { Interaction } from '@weave/core/public';
import { model, scripted, answer, call } from './model';
export function environment(t: TestContext, responses: Parameters<typeof scripted>, options: Options = {}, git = true) {
  const root = mkdtempSync(join(tmpdir(), 'weave test ')),
    dir = join(root, '笔记');
  mkdirSync(dir);
  if (git) emptyRepository(dir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { client, requests } = scripted(...responses);
  const create = () =>
    new Service({
      templates: resolve('templates'),
      filename: join(root, 'db'),
      worktrees: join(root, 'worktrees'),
      client: (m) => ({ ...client, model: m }),
      defaults: {
        provider: { name: 'fixture', baseURL: model.baseURL, protocol: 'chat' },
        model: {
          name: 'fixture',
          providerId: 'default',
          id: 'fixture',
          window: model.window,
          maxOutput: model.maxOutput,
        },
      },
      ...options,
    });
  const s = create(),
    workspaceId = s.library.publish('workspaces', { name: '测试', path: dir, grants: defaultGrants }).id;
  const input = {
    workspaceId,
    workflowId: 'requirement-analysis',
  };
  return { root, dir, create, s, requests, input, workspaceId };
}
export function reply(s: Service, q: Interaction, label: string, text?: string) {
  const [first, next] = q.questions,
    option = first.options.find((o) => o.label === label);
  return s.answer(q.id, q.revision, {
    [first.id]: option ? { selected: [option.id] } : { text: label },
    ...(text ? { [next.id]: { text } } : {}),
  });
}
export const selection = (member = 'P1', id = 'select_speaker') =>
  call('select_speaker', { topic: 'T1', member, question: '空白标题应如何处理？' }, id);
export const secondSelection = () => selection('P2', 'select_speaker_2');
export const clarify = (sufficient = true, gaps?: string[]) =>
  call(
    'clarify_requirement',
    { sufficient, summary: sufficient ? '需求信息充分' : '仍有缺口', ...(gaps ? { gaps } : {}) },
    'clarify',
  );
export const startDebate = () =>
  answer(
    '',
    call('create_topic', { title: '标题' }, 'create_topic'),
    call('create_participant', { role: '产品' }, 'create_participant_1'),
    call('create_participant', { role: '测试' }, 'create_participant_2'),
    selection(),
  );
export const startAnalysis = () =>
  answer(
    '',
    clarify(),
    call('create_topic', { title: '标题' }, 'create_topic'),
    call('create_participant', { role: '产品' }, 'create_participant_1'),
    call('create_participant', { role: '测试' }, 'create_participant_2'),
    selection(),
  );
export const closeTopic = () =>
  call('finish_topic', { topic: 'T1', converged: true, conclusion: '拒绝保存' });
