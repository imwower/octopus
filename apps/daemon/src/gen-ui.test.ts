import test from 'node:test';
import assert from 'node:assert/strict';
import { CmdError } from '@octopus/catalog';
import { hasInteractiveUi, UI_MAX_BYTES, UI_MAX_DEPTH, UI_MAX_NODES, UI_RESPONSE_MAX_BYTES, validateUiResponse, validateUiSpec } from './gen-ui.ts';

function expectInvalid(fn: () => unknown, pattern?: RegExp) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof CmdError, `expected CmdError, got ${String(err)}`);
    assert.equal(err.code, 'INVALID_ARGUMENTS');
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

test('validateUiSpec 接受全部 8 种白名单组件并补齐 version=1', () => {
  const spec = validateUiSpec({
    title: '发布确认',
    blocks: [
      {
        type: 'card',
        title: '方案对比',
        badge: '推荐',
        blocks: [
          {
            type: 'stack',
            direction: 'horizontal',
            blocks: [
              { type: 'text', content: '灰度发布降低风险', tone: 'muted' },
              { type: 'kv', items: [{ label: '耗时', value: '15 分钟' }] },
            ],
          },
        ],
      },
      { type: 'metrics', items: [{ label: 'P95', value: '120ms', delta: '-10ms', tone: 'good' }] },
      { type: 'chart', kind: 'bar', title: '阶段耗时', items: [{ label: '构建', value: 40, unit: 's', tone: 'accent' }] },
      { type: 'chart', kind: 'donut', title: '流量占比', items: [{ label: '新版', value: 20, unit: '%' }, { label: '旧版', value: 80, unit: '%' }] },
      { type: 'actions', items: [{ id: 'go', label: '立即灰度', value: 'canary', style: 'primary' }, { id: 'stop', label: '暂缓', style: 'danger' }] },
      {
        type: 'form',
        id: 'cfg',
        submit_label: '确认提交',
        fields: [
          { name: 'env', label: '环境', type: 'select', required: true, options: [{ label: '生产', value: 'prod' }, { label: '预发', value: 'stage' }], default: 'prod' },
          { name: 'mode', label: '策略', type: 'radio', required: true, options: [{ label: '自动', value: 'auto' }, { label: '手动', value: 'manual' }] },
          { name: 'note', label: '备注', type: 'textarea', placeholder: '可选' },
          { name: 'owner', label: '负责人', type: 'text' },
          { name: 'notify', label: '通知群聊', type: 'checkbox', default: true },
        ],
      },
    ],
  });
  assert.equal(spec.version, 1);
  assert.equal(spec.blocks.length, 6);
  assert.equal(hasInteractiveUi(spec), true);
});

test('validateUiSpec 拒绝未知类型、多余字段、非法协议与非法版本', () => {
  expectInvalid(() => validateUiSpec({ version: 2, blocks: [{ type: 'text', content: 'hi' }] }), /version/);
  expectInvalid(() => validateUiSpec({ blocks: [{ type: 'html', content: '<script>' }] }), /白名单/);
  expectInvalid(() => validateUiSpec({ blocks: [{ type: 'text', content: 'hi', style: 'color:red' }] }), /不支持的字段/);
  expectInvalid(() => validateUiSpec({ blocks: [{ type: 'text', content: 'javascript:alert(1)' }] }), /不允许的协议/);
  expectInvalid(() => validateUiSpec({ blocks: [{ type: 'chart', kind: 'bar', items: [{ label: 'a', value: -1 }] }] }), /非负有限数字/);
  expectInvalid(() => validateUiSpec({ blocks: [{ type: 'form', fields: [{ name: 'a', label: 'A', type: 'select' }] }] }), /options/);
  expectInvalid(() => validateUiSpec({
    blocks: [
      { type: 'actions', items: [{ id: 'dup', label: 'A' }] },
      { type: 'actions', items: [{ id: 'dup', label: 'B' }] },
    ],
  }), /重复/);
  expectInvalid(() => validateUiSpec({
    blocks: [
      { type: 'form', fields: [{ name: 'a', label: 'A', type: 'text' }] },
      { type: 'form', fields: [{ name: 'b', label: 'B', type: 'text' }] },
    ],
  }), /最多包含 1 个 form/);
});

test('validateUiSpec 强制校验深度、节点数与总字节上限', () => {
  // 深度超限：UI_MAX_DEPTH = 5，构造深度 6
  let nested: Record<string, unknown> = { type: 'text', content: 'deep' };
  for (let i = 0; i < UI_MAX_DEPTH; i++) nested = { type: 'card', blocks: [nested] };
  expectInvalid(() => validateUiSpec({ blocks: [nested] }), /嵌套深度/);

  // 节点总数超限：UI_MAX_NODES = 40
  const many = Array.from({ length: UI_MAX_NODES + 1 }, (_, i) => ({ type: 'text', content: `item ${i}` }));
  expectInvalid(() => validateUiSpec({ blocks: many }), /节点总数/);

  // 总字节超限：> 16 KiB
  const big = Array.from({ length: 12 }, () => ({ type: 'text', content: 'x'.repeat(1800) }));
  assert.ok(Buffer.byteLength(JSON.stringify({ blocks: big }), 'utf8') > UI_MAX_BYTES);
  expectInvalid(() => validateUiSpec({ blocks: big }), /体积超过上限/);
});

test('hasInteractiveUi 与 validateUiResponse 正确校验按钮和表单提交', () => {
  const displayOnly = validateUiSpec({ blocks: [{ type: 'text', content: '仅展示' }] });
  assert.equal(hasInteractiveUi(displayOnly), false);

  const spec = validateUiSpec({
    blocks: [
      { type: 'actions', items: [{ id: 'ok', label: '通过', value: 'pass' }] },
      {
        type: 'form',
        id: 'f1',
        fields: [
          { name: 'env', label: '环境', type: 'select', required: true, options: [{ label: '生产', value: 'prod' }] },
          { name: 'note', label: '说明', type: 'text' },
          { name: 'confirm', label: '确认', type: 'checkbox', required: true },
        ],
      },
    ],
  });

  const actRes = validateUiResponse(spec, 9, { action_id: 'ok' });
  assert.equal(actRes.summary, '已选择：通过');
  assert.deepEqual(actRes.response, { message_id: 9, kind: 'action', action_id: 'ok', label: '通过', value: 'pass' });

  expectInvalid(() => validateUiResponse(spec, 9, { action_id: 'missing' }), /未找到/);
  expectInvalid(() => validateUiResponse(spec, 9, {}), /二选一|之一/);
  expectInvalid(() => validateUiResponse(spec, 9, { action_id: 'ok', values: {} }), /之一/);

  expectInvalid(() => validateUiResponse(spec, 9, { values: { env: '', confirm: true } }), /必填项/);
  expectInvalid(() => validateUiResponse(spec, 9, { values: { env: 'prod', confirm: false } }), /必填项/);
  expectInvalid(() => validateUiResponse(spec, 9, { values: { env: 'invalid', confirm: true } }), /选项无效/);
  expectInvalid(() => validateUiResponse(spec, 9, { values: { env: 'prod', confirm: true, extra: '1' } }), /不包含字段/);

  const formRes = validateUiResponse(spec, 9, { values: { env: 'prod', note: '马上发布', confirm: true } });
  assert.equal(formRes.summary, '已提交：环境：生产；说明：马上发布；确认：是');
  assert.deepEqual(formRes.response, {
    message_id: 9,
    kind: 'form',
    form_id: 'f1',
    values: { env: 'prod', note: '马上发布', confirm: true },
  });
});

test('validateUiResponse 对 select/radio 按原值精确匹配，不因 trim 误匹配其他选项', () => {
  const spec = validateUiSpec({
    blocks: [
      {
        type: 'form',
        id: 'exact',
        fields: [
          {
            name: 'sel',
            label: '下拉',
            type: 'select',
            required: true,
            options: [
              { label: '精确项', value: 'review' },
              { label: '带空格项', value: ' review ' },
            ],
          },
          {
            name: 'rad',
            label: '单选',
            type: 'radio',
            required: true,
            options: [
              { label: '精确单选', value: 'review' },
              { label: '带空格单选', value: ' review ' },
            ],
          },
          { name: 'note', label: '自由文本', type: 'text' },
        ],
      },
    ],
  });

  const res = validateUiResponse(spec, 11, { values: { sel: ' review ', rad: ' review ', note: '  说明  ' } });
  assert.equal(res.summary, '已提交：下拉：带空格项；单选：带空格单选；自由文本：说明');
  assert.deepEqual(res.response, {
    message_id: 11,
    kind: 'form',
    form_id: 'exact',
    values: { sel: ' review ', rad: ' review ', note: '说明' },
  });

  // 裁剪后虽等于 review，但原值不在选项列表中，必须拒绝
  expectInvalid(() => validateUiResponse(spec, 11, { values: { sel: '  review  ', rad: 'review' } }), /选项无效/);
});

test('validateUiSpec 与 validateUiResponse 拒绝原型污染保留字段名与超 16 KiB 作答载荷', () => {
  for (const reserved of ['__proto__', 'constructor', 'prototype']) {
    expectInvalid(() => validateUiSpec({
      blocks: [{ type: 'form', fields: [{ name: reserved, label: '保留', type: 'text' }] }],
    }), /保留字段名/);
  }

  const fields = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, label: `字段${i}`, type: 'textarea' as const }));
  const spec = validateUiSpec({ blocks: [{ type: 'form', id: 'big', fields }] });

  const rawProto = JSON.parse('{"__proto__":"x","f0":"ok"}') as Record<string, unknown>;
  expectInvalid(() => validateUiResponse(spec, 12, { values: rawProto }), /保留字/);
  expectInvalid(() => validateUiResponse(spec, 12, { values: { constructor: 'x', f0: 'ok' } }), /保留字/);
  expectInvalid(() => validateUiResponse(spec, 12, { values: { prototype: 'x', f0: 'ok' } }), /保留字/);

  const hugeValues = Object.fromEntries(fields.map(f => [f.name, 'x'.repeat(1900)]));
  assert.ok(Buffer.byteLength(JSON.stringify({ message_id: 12, kind: 'form', form_id: 'big', values: hugeValues }), 'utf8') > UI_RESPONSE_MAX_BYTES);
  expectInvalid(() => validateUiResponse(spec, 12, { values: hugeValues }), /体积超过上限/);

  // 合法但字段总长度超过 2000 字符时，summary 截断到合理上限，避免撑爆 inbox.read
  const mediumValues = Object.fromEntries(fields.slice(0, 4).map(f => [f.name, 'm'.repeat(1500)]));
  const okRes = validateUiResponse(spec, 12, { values: mediumValues });
  assert.ok(Buffer.byteLength(JSON.stringify(okRes.response), 'utf8') <= UI_RESPONSE_MAX_BYTES);
  assert.ok(okRes.summary.length <= 2000);
});
