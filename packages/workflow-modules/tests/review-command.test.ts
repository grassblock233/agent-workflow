import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReviewRecord } from '../src/team/plan';
import { linkReviewIssues, reviewCommand } from '../src/team/stages';
test('接受风险只沿用明确关联且相关实现未变的记录', () => {
  const issue = { id:'D',title:'间距',severity:'minor' as const,reason:'间距不一致',
    locations:[{path:'form.vue'}], evidenceRefs:['read'] };
  const previous: ReviewRecord = {
    slot:'s',instance:'a',invocation:'i',integration:'c',candidate:'old',generation:1,version:1,
    designDigest:'design',text:'间距',passed:false,verdict:'failed',evidence:[],issues:[issue],
    reply:{action:'revise',requestId:'r',additions:[],decisions:[{issueId:'D',action:'accept_risk',reason:'保留'}],
      binding:{runId:'run',frameId:'f',judgeSlotId:'j',reviewId:'s',candidateSha:'old',designDigest:'design',round:1}},
  };
  for (const [path,link,expected] of [['login.ts','D','保留'],['form.vue','D',undefined],['login.ts','unknown',undefined]]) {
    const next: ReviewRecord = {...previous,candidate:'new',issues:[{...issue,id:'next',previousIssueId:link}]};
    linkReviewIssues(previous,next,new Set([path!]),new Set(['form.vue']));
    assert.equal(next.issues![0].inheritedRisk,expected);
  }
});

test('独立审查只接受候选目录下的单个前台测试文件', () => {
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
