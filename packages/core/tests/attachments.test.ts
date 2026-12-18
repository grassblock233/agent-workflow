import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyAttachments, type PreparedRun } from '../src/attachments';
import type { Workspace } from '../src/public';

const root = mkdtempSync(join(tmpdir(), 'Weave 附件 '));
const workspacePath = join(root, 'workspace');
const extra = join(root, 'extra');
const outside = join(root, 'outside');
mkdirSync(workspacePath);
mkdirSync(extra);
mkdirSync(outside);
writeFileSync(join(workspacePath, 'note.txt'), 'inside');
writeFileSync(join(extra, 'shared.txt'), 'shared');
writeFileSync(join(outside, 'secret.txt'), 'outside');
mkdirSync(join(workspacePath, 'folder'));
symlinkSync(outside, join(workspacePath, 'link'), 'junction');
const workspace = {
  name: 'w',
  path: workspacePath,
  grants: {},
  roots: [{ path: extra, write: false }],
} as Workspace;

function prepared(key: string, type: string, value: unknown, source: 'start' | 'input' = 'input'): PreparedRun {
  const nodeId = source === 'start' ? 'start' : 'in';
  return {
    graph: {
      nodes:
        source === 'start'
          ? [{ id: 'start', type: 'start', config: { outputs: { [key]: type } } }]
          : [{ id: 'in', type: 'input', config: { name: '附件', value } }],
      edges: [],
    },
    input: source === 'start' ? { [key]: value } : {},
    form: [
      {
        key,
        node: nodeId,
        port: key,
        name: '附件',
        type,
        required: true,
        order: 0,
        source,
      },
    ],
    resolved: { [key]: value },
  };
}

test('File 输入解析相对路径、忽略旧版附加目录授权并写回真实路径', () => {
  const inside = applyAttachments(prepared('file', 'File', 'note.txt'), workspace);
  assert.equal(inside.resolved.file, join(workspacePath, 'note.txt'));
  assert.equal((inside.graph.nodes[0].config as { value: string }).value, join(workspacePath, 'note.txt'));
  assert.throws(
    () => applyAttachments(prepared('file', 'File', join(extra, 'shared.txt')), workspace),
    /ATTACHMENT_NOT_AUTHORIZED/,
  );
  assert.throws(
    () => applyAttachments(prepared('dir', 'Directory', extra), workspace),
    /ATTACHMENT_NOT_AUTHORIZED/,
  );
  const start = applyAttachments(prepared('file', 'File', 'note.txt', 'start'), workspace);
  assert.equal(start.input.file, join(workspacePath, 'note.txt'));
  const directory = applyAttachments(prepared('dir', 'Directory', 'folder'), workspace);
  assert.equal(directory.resolved.dir, join(workspacePath, 'folder'));
});

test('File/Directory 拒绝缺失、类型不符、越权和溢出链接', () => {
  assert.throws(
    () => applyAttachments(prepared('file', 'File', 'missing.txt'), workspace),
    /ATTACHMENT_NOT_FOUND/,
  );
  assert.throws(
    () => applyAttachments(prepared('file', 'File', 'folder'), workspace),
    /ATTACHMENT_TYPE/,
  );
  assert.throws(
    () => applyAttachments(prepared('dir', 'Directory', 'note.txt'), workspace),
    /ATTACHMENT_TYPE/,
  );
  assert.throws(
    () => applyAttachments(prepared('file', 'File', join(outside, 'secret.txt')), workspace),
    /ATTACHMENT_NOT_AUTHORIZED/,
  );
  assert.throws(
    () => applyAttachments(prepared('file', 'File', join('link', 'secret.txt')), workspace),
    /ATTACHMENT_NOT_AUTHORIZED/,
  );
});

test('非文件类型输入不改变原始值', () => {
  const value = prepared('task', 'String', '保存笔记');
  const result = applyAttachments(value, workspace);
  assert.deepEqual(result.resolved, { task: '保存笔记' });
  assert.deepEqual(result.graph, value.graph);
});

test.after(() => rmSync(root, { recursive: true, force: true }));
