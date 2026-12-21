import test from 'node:test';
import assert from 'node:assert/strict';
import { startAnalysis, secondSelection, closeTopic, environment } from '../fixtures/business';
import { scripted,answer,call } from '../fixtures/model';
import type { Values } from '@weave/core/public';

test('群聊工具成员只发布最终发言，私有流按行脱敏', async (t) => {
  const { client } = scripted(startAnalysis(),answer('核实中',call('glob',{pattern:'*.md'})),answer('首次发言'),answer('',secondSelection()),answer('再次发言'),answer('',closeTopic(),call('finish_discussion',{summary:'完成'})),answer('需求'),answer('设计'));
  const { s, input } = environment(t, [], {
    client: (model) => ({
      ...client,
      model,
      async stream(request) {
        request.onEvent?.({ type: 'reasoning', text: '实时思考\npassword: ' });
        request.onEvent?.({ type: 'reasoning-summary', text: '推理摘要\n' });
        request.onEvent?.({ type: 'arguments', text: '工具参数\n' });
        request.onEvent?.({ type: 'text', text: '正文\npassword: ' });
        request.onEvent?.({ type: 'reasoning', text: '思考敏感值' });
        request.onEvent?.({ type: 'text', text: '敏感值' });
        return client.stream(request);
      },
    }),
  });
  t.after(() => s.close());
  let reasoning = '';
  const live: string[] = [];
  const publish = s.events.publish.bind(s.events);
  s.events.publish = (event) => {
    publish(event);
    if (event.type !== 'stream.delta') return;
    const { payload } = event.payload as {
      payload: { type: string; text: string; publicSpeaker?: unknown };
    };
    if (payload.type === 'reasoning') reasoning += payload.text;
    if (payload.publicSpeaker) live.push(payload.text);
  };
  const workflow=structuredClone(s.library.current('workflows',input.workflowId).value);
  workflow.graph.nodes[0].config.value='删除笔记';
  const workflowId=s.library.publish('workflows',{name:'公开发言',graph:workflow.graph}).id;
  const run = await s.start({...input,workflowId});
  await s.idle();
  const view = s.snapshot(run.id);
  assert.equal(view.status, 'completed', view.reason);
  const speeches = view.discussion.filter((entry) => entry.type === 'discussion.speech');
  assert.match(reasoning, /实时思考\n/);
  assert.match(reasoning, /REDACTED/);
  assert.doesNotMatch(reasoning, /思考敏感值/);
  assert.doesNotMatch(JSON.stringify(view), /实时思考|思考敏感值/);
  const local = s.trace(run.id, 0, 100, speeches[0].nodeInvocationId);
  const thoughts = local.entries.filter(row => row.type === 'business').map(row => (row.detail as Values).localThought);
  assert.match(JSON.stringify(thoughts), /实时思考/);
  assert.match(JSON.stringify(thoughts), /REDACTED/);
  assert.doesNotMatch(JSON.stringify(thoughts), /思考敏感值/);
  assert.deepEqual(live, []);
  assert.deepEqual(speeches.map(entry => (entry.detail as Values).text), ['首次发言', '再次发言']);
  assert.doesNotMatch(JSON.stringify(view.discussion), /核实中|工具参数|敏感值/);
});
