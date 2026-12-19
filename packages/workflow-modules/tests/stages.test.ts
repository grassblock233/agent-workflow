import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDesignLocal,
  importDesign,
  jsonSafe,
  stageSpec,
  type DesignSpec,
  type StageSpec,
} from '@weave/workflow-modules/shared';

test('本地设计校验允许缺少需求正文，但仍核对章节、验收条件与引用形态', () => {
  const design: DesignSpec = {
    ...importDesign('设计', '设计正文', ['拒绝空白']),
    requirementSpec: { id: 'req-1', version: 2 },
    acceptanceCriteria: [
      { id: 'AC-1', text: '拒绝空白', requirementIds: ['R-1'] },
      { id: 'AC-2', text: '保存成功', requirementIds: ['R-2'] },
    ],
  };
  checkDesignLocal(design);
  assert.throws(
    () => checkDesignLocal({ ...design, requirementSpec: { id: 'bad id', version: 1 } }),
    /INVALID_REQUIREMENT_REFERENCE/,
  );
  assert.throws(
    () => checkDesignLocal({ ...design, sections: [] }),
    /INVALID_SECTIONS/,
  );
  assert.throws(
    () =>
      checkDesignLocal({
        ...design,
        acceptanceCriteria: [{ id: 'AC-1', text: '拒绝空白', requirementIds: [] }],
      }),
    /INVALID_CRITERION/,
  );
  assert.throws(
    () =>
      checkDesignLocal({
        ...design,
        acceptanceCriteria: [
          { id: 'AC-1', text: '拒绝空白', requirementIds: ['R-1', 'R-1'] },
        ],
      }),
    /INVALID_CRITERION/,
  );
  // 外部设计没有内部需求引用时，允许条件不引用需求条目。
  const external = importDesign('外部', '正文', ['条件']);
  checkDesignLocal(external);
});

test('JSON 端口值去掉 undefined 字段，内部阶段配置必须与声明的端口一致', () => {
  assert.deepEqual(
    jsonSafe({ a: 1, b: undefined, nested: { c: undefined, d: [1, undefined, 2] } }),
    { a: 1, nested: { d: [1, 2] } },
  );
  const spec: StageSpec = {
    name: 'stage-x',
    inputs: { a: 'String', b: 'JSON?' },
    outputs: { c: 'JSON' },
    fields: ['itemId'],
  };
  const config = {
    name: 'stage-x',
    itemId: 'i-1',
    inputs: { a: 'String', b: 'JSON?' },
    outputs: { c: 'JSON' },
  };
  assert.deepEqual(stageSpec(config, spec), {
    inputs: { a: 'String', b: 'JSON?' },
    outputs: { c: 'JSON' },
  });
  assert.throws(
    () => stageSpec({ ...config, inputs: { a: 'String' } }, spec),
    /INVALID_STAGE_PORTS inputs/,
  );
  assert.throws(
    () => stageSpec({ ...config, outputs: { c: 'String' } }, spec),
    /INVALID_STAGE_PORTS outputs/,
  );
  assert.throws(() => stageSpec({ ...config, extra: true }, spec), /INVALID_STAGE_FIELD extra/);
  assert.throws(() => stageSpec({ ...config, itemId: null }, spec), /INVALID_STAGE_CONFIG itemId/);
  assert.throws(() => stageSpec({ ...config, name: 'other' }, spec), /INVALID_STAGE_CONFIG name/);
});
