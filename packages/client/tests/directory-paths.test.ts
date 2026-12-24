import assert from 'node:assert/strict';
import test from 'node:test';
import { breadcrumbs, filterDirectories } from '../src/projects/logic';

test('共享路径的面包屑止于共享根目录', () => {
  const share = String.raw`\\server\团队`;
  assert.deepEqual(breadcrumbs(share + String.raw`\设计 文档\第九组`), [
    { label: share, path: share },
    { label: '设计 文档', path: share + String.raw`\设计 文档` },
    { label: '第九组', path: share + String.raw`\设计 文档\第九组` },
  ]);
  assert.deepEqual(breadcrumbs('/a'), [{ label: '/', path: '/' }, { label: 'a', path: '/a' }]);
});

test('搜索识别规范等价的文件夹名并保留原始路径', () => {
  const row = { name: 'Cafe\u0301', path: '/Cafe\u0301' };
  assert.deepEqual(filterDirectories([row], 'CAFÉ', false), [row]);
});
