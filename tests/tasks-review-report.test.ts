import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import ReviewReport from '../src/client/features/tasks/ReviewReport.tsx';
import type {Review} from '../src/client/features/tasks/model.ts';
const render = (review?: Review) => renderToStaticMarkup(createElement(ReviewReport, {review}));
const base: Review = {reviewedCommit: 'abc123', verdict: 'passed'};

test('验收报告展示每个条件的判定和证据，而非仅显示总通过', () => {
    const html = render({...base, items: [{check: '刷新保留', passed: true, evidence: 'tests/storage.test.ts:15'},
        {check: '空输入拒绝', passed: false, evidence: '提交空白仍生成任务'}]});
    assert.match(html, /通过.*刷新保留.*tests\/storage.test.ts:15.*未通过.*空输入拒绝.*提交空白仍生成任务/s);
    assert.match(html, /abc123/);
});
test('展示真实命令成功、失败和未知状态，不把空退出码当零', () => {
    const html = render({...base, evidence: [{command: 'npm test', ok: true, code: 0},
        {command: 'npm run build', ok: false, code: 1, error: '类型错误'}, {command: 'unknown', code: null}]});
    assert.match(html, /npm test.*执行成功.*退出码：0.*npm run build.*执行失败.*退出码：1.*类型错误.*执行状态未知.*未记录/s);
});
test('超过三条的建议全部展示并与阻塞问题区分', () => {
    const html = render({...base, verdict: 'failed', issues: ['缺少保存'], suggestions: ['建议一', '建议二', '建议三', '建议四', '建议五']});
    assert.match(html, /独立审查未通过/);
    for (const value of ['阻塞问题', '缺少保存', '非阻塞建议（5）', '建议四', '建议五']) assert.ok(html.includes(value));
});
test('没有测试记录时明确说明，不伪造自动测试通过', () => {
    const html = render({...base, noTestsReason: '静态文件，经人工核对'});
    assert.match(html, /未记录测试命令/);
    assert.match(html, /静态文件，经人工核对/);
    assert.doesNotMatch(html, /执行成功/);
});
test('没有审查报告或未知判定时不显示审查通过', () => {
    assert.match(render(), /暂无审查报告/);
    assert.doesNotMatch(render(), /独立审查通过/);
    assert.match(render({...base, verdict: 'unknown'}), /审查状态未知/);
});
test('兼容历史空项和缺失字段，不崩溃也不把未知条件当通过', () => {
    const html = render({...base, items: [null, {}, '旧记录'], evidence: [null, {}]});
    assert.match(html, /未确认/);
    assert.match(html, /未记录验收条件/);
    assert.match(html, /未记录证据/);
    assert.match(html, /执行状态未知/);
});
test('不执行报告中的 HTML，也不展开原始测试输出', () => {
    const html = render({...base, items: [{check: '<script>x</script>', passed: true, evidence: '<img onerror=x>'}],
        evidence: [{command: '<script>shell</script>', stdout: 'PRIVATE_OUTPUT', stderr: 'PRIVATE_STDERR', ok: true, code: 0}]});
    assert.doesNotMatch(html, /<script>|<img |PRIVATE_OUTPUT|PRIVATE_STDERR/);
    assert.match(html, /&lt;script&gt;/);
});

 test('异常报告字段不导致整块验收页面崩溃', () => {
    const malformed = {verdict: 'failed', reviewedCommit: {bad: true}, issues: 'not-an-array',
        suggestions: [null, {bad: true}, '保留有效建议'], noTestsReason: {bad: true}} as unknown as Review;
    const html = render(malformed);
    assert.match(html, /保留有效建议/);
    assert.match(html, /未记录/);
    assert.match(html, /报告包含无效字段/);
 });
