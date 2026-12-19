import test from 'node:test';
import assert from 'node:assert/strict';
import { candidate, design, environment, review } from '../fixtures/business';
import { scripted } from '../fixtures/model';
import type { PublicSpeaker, Values } from '@weave/core/public';

test('群聊预览只标记点名发言的正文，保留调用身份并按行脱敏', async (t) => {
  const { client } = scripted(...candidate(), ...review(), ...design());
  const { s, input } = environment(t, [], {
    client: (model) => ({
      ...client,
      model,
      async stream(request) {
        request.onEvent?.({ type: 'reasoning-summary', text: '推理摘要\n' });
        request.onEvent?.({ type: 'arguments', text: '工具参数\n' });
        request.onEvent?.({ type: 'text', text: '正文\npassword: ' });
        request.onEvent?.({ type: 'text', text: '敏感值' });
        return client.stream(request);
      },
    }),
  });
  t.after(() => s.close());
  const live = new Map<string, { speaker: PublicSpeaker; text: string }>();
  const publish = s.events.publish.bind(s.events);
  s.events.publish = (event) => {
    publish(event);
    if (event.type !== 'stream.delta') return;
    const { invocationId, payload } = event.payload as {
      invocationId: string;
      payload: { type: string; text: string; publicSpeaker?: PublicSpeaker };
    };
    if (!payload.publicSpeaker) return;
    assert.equal(payload.type, 'text');
    live.set(invocationId, {
      speaker: payload.publicSpeaker,
      text: (live.get(invocationId)?.text ?? '') + payload.text,
    });
  };
  const run = await s.start(input);
  await s.idle();
  const view = s.snapshot(run.id);
  assert.equal(view.status, 'completed', view.reason);
  const speeches = view.discussion.filter((entry) => entry.type === 'discussion.speech');
  assert.equal(live.size, 4);
  assert.equal(speeches.length, live.size);
  for (const entry of speeches) {
    const { invocationId, discussion, topic, role } = entry.detail as Values;
    assert.deepEqual(live.get(String(invocationId)), {
      speaker: { discussion, topic, role, nodeInvocationId: entry.nodeInvocationId },
      text: '正文\n[REDACTED]',
    });
  }
});
