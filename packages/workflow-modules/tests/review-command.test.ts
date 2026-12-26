import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReviewRecord } from '../src/team/plan';
import { linkReviewIssues, reviewCommand } from '../src/team/stages';
test('仅关联相同问题，不继承风险决定', () => {
  const issue = { id:'D',title:'间距',severity:'minor' as const,reason:'间距不一致',
    locations:[{path:'form.vue'}], evidenceRefs:['read'] };
  const previous: ReviewRecord = {
    slot:'s',instance:'a',invocation:'i',generation:1,version:1,
    designDigest:'design',text:'间距',passed:false,verdict:'failed',evidence:[],issues:[issue],
    reply:{action:'revise',requestId:'r',additions:[],decisions:[{issueId:'D',action:'accept_risk',reason:'保留'}],
      binding:{runId:'run',frameId:'f',judgeSlotId:'j',reviewId:'s',designDigest:'design',round:1}},
  };
  for (const link of ['D','unknown']) {
    const next: ReviewRecord = {...previous,issues:[{...issue,id:'next',previousIssueId:link}]};
    linkReviewIssues(previous,next);
    assert.equal(next.issues![0].previousIssueId,link==='D'?link:undefined);
    assert.ok(!('inheritedRisk' in next.issues![0]));
  }
});

test('独立审查只接受工作区下的单个前台测试文件', () => {
  const prefix = 'node --permission --allow-fs-read=. --test --experimental-test-isolation=none ';
  const command = prefix + 'test/delete.test.cjs';
  assert.equal(reviewCommand({ command }), true);
  for (const file of [
    '../other.test.js',
    '/tmp/file.test.mjs',
    'file.test.js; echo x',
    '-e',
    './a.test.js',
    'a.test.js\necho x',
    'a.test.js b.test.js',
  ]) {
    assert.equal(reviewCommand({ command: prefix + file }), false);
  }
  for (const extra of [{ background: true }, { cwd: '..' }])
    assert.equal(reviewCommand({ command, ...extra }), false);
});
