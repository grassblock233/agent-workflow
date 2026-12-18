import test from 'node:test';
import assert from 'node:assert/strict';
import { importDesign, specIndex, specReaderTools } from '@weave/workflow-modules/shared';

test('规格读取只返回固定版本索引、章节或条目，不携带无关正文', () => {
  const long = '无关章节正文'.repeat(5000);
  const requirement = {
    kind: 'requirement' as const,
    id: 'req-1',
    version: 3,
    title: '需求',
    sections: [
      { id: 'S1', order: 1, title: '概述', markdown: long },
      { id: 'S2', order: 2, title: '边界', markdown: '边界正文' },
    ],
    requirements: [
      { id: 'R-1', text: '保存时去空格', sectionId: 'S1' },
      { id: 'R-2', text: '拒绝全空白', sectionId: 'S2' },
    ],
    decisions: [{ id: 'D-1', answerRef: 'a1', text: '拒绝保存' }],
  };
  const design = importDesign('设计', '设计正文', ['保存成功', '拒绝空白']);
  const read = specReaderTools({ requirement, design })[0];
  const run = (args: any): any => read.execute(args, {} as any);
  const requirementIndex = run({ kind: 'requirement' });
  assert.equal(requirementIndex.status, 'success');
  assert.deepEqual(specIndex(requirement).sections, [
    { id: 'S1', title: '概述', length: long.length },
    { id: 'S2', title: '边界', length: 4 },
  ]);
  assert.ok(!JSON.stringify(requirementIndex.status === 'success' ? requirementIndex.data : null).includes('无关章节正文'));
  assert.ok(JSON.stringify(requirementIndex.status === 'success' ? requirementIndex.data : null).includes('R-2'));
  const section = run({ kind: 'requirement', section: 'S1' });
  assert.equal(section.status, 'success');
  assert.equal(section.status === 'success' ? (section.data as any).section.markdown : '', long);
  const item = run({ kind: 'requirement', item: 'R-2' });
  assert.equal(item.status, 'success');
  assert.equal(item.status === 'success' ? (item.data as any).item.text : '', '拒绝全空白');
  const designIndex = run({ kind: 'design' });
  assert.equal(designIndex.status, 'success');
  assert.ok(JSON.stringify(designIndex.status === 'success' ? designIndex.data : null).includes('AC-2'));
  assert.equal((run({ kind: 'design', item: 'AC-2' }) as any).data.item.text, '拒绝空白');
  assert.equal((run({ kind: 'design', section: 'S1' }) as any).data.section.markdown, '设计正文');
  const missingSection = run({ kind: 'design', section: 'missing' });
  assert.equal(missingSection.status, 'error');
  assert.equal((missingSection as any).code, 'UNKNOWN_SECTION');
  const missingItem = run({ kind: 'requirement', item: 'R-9' });
  assert.equal(missingItem.status, 'error');
  assert.equal((missingItem as any).code, 'UNKNOWN_ITEM');
  assert.equal((run({ kind: 'design' }) as any).status, 'success');
});
test('缺少所请求的规格时返回 SPEC_UNAVAILABLE', () => {
  const design = importDesign('设计', '正文', ['条件']);
  const read = specReaderTools({ design })[0];
  const result: any = read.execute({ kind: 'requirement' } as any, {} as any);
  assert.equal(result.status, 'error');
  assert.equal((result as any).code, 'SPEC_UNAVAILABLE');
});
