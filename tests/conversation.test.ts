import test from 'node:test';
import assert from 'node:assert/strict';
import {choiceLimits, validAnswer, validQuestions, type ChoiceQuestion} from '../src/shared/conversation.ts';

const question: ChoiceQuestion = {question: '选择负责人？', options: [' Alice ', 'Bob']};

test('合法的选择题通过校验：选项保留原样，空白只用于判定', () => {
    assert.equal(validQuestions([question]), true);
    assert.equal(validQuestions([{question: 'A', options: ['x', 'y']}]), true);
});

test('题目数量在 1～24 之间', () => {
    assert.equal(validQuestions([]), false);
    assert.equal(validQuestions(Array(choiceLimits.maxItems).fill(question)), true);
    assert.equal(validQuestions(Array(choiceLimits.maxItems + 1).fill(question)), false);
});

test('每题 2～12 个选项，且选项不能重复或为空白', () => {
    assert.equal(validQuestions([{question: 'A', options: ['x']}]), false);
    assert.equal(validQuestions([{question: 'A', options: Array(13).fill('x')}]), false);
    assert.equal(validQuestions([{question: 'A', options: ['x', ' x ']}]), false);
    assert.equal(validQuestions([{question: 'A', options: ['x', '  ']}]), false);
});

test('题目字段不能有额外属性，题干不能为空', () => {
    assert.equal(validQuestions([{question: 'A', options: ['x', 'y'], extra: 1}]), false);
    assert.equal(validQuestions([{question: '   ', options: ['x', 'y']}]), false);
});

test('答案只能是合法的 option 下标或非空的 custom', () => {
    assert.equal(validAnswer(question, {option: 0}), true);
    assert.equal(validAnswer(question, {option: 1}), true);
    assert.equal(validAnswer(question, {custom: '张三'}), true);
    assert.equal(validAnswer(question, {option: 2}), false);
    assert.equal(validAnswer(question, {option: -1}), false);
    assert.equal(validAnswer(question, {option: 1.5}), false);
    assert.equal(validAnswer(question, {custom: '   '}), false);
});

test('草稿允许还没写完的自定义答案，正式答案要求非空', () => {
    assert.equal(validAnswer(question, {custom: ''}, true), true);
    assert.equal(validAnswer(question, {custom: ''}, false), false);
});

test('答案必须恰好只有一个字段', () => {
    assert.equal(validAnswer(question, {}), false);
    assert.equal(validAnswer(question, {option: 0, custom: '张三'}), false);
    assert.equal(validAnswer(question, null), false);
});
