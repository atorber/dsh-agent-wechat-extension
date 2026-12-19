import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools';

import { wechatToolDefinitions } from './catalog.ts';

test('every tool output schema stays inside the registry-enforced JsonSchema subset', () => {
  const tools = wechatToolDefinitions();
  assert.equal(tools.length, 22);
  for (const tool of tools) {
    // The registry asserts this before a tool lands. An unsupported keyword
    // (a `type` array, for one) throws at registration and the host retries
    // forever, so it has to fail here first.
    assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), tool.name);
  }
});

test('nullable output fields accept a string and null, and reject anything else', () => {
  const byName = new Map(wechatToolDefinitions().map((tool) => [tool.name, tool]));
  const forward = byName.get('wechat_forward');
  const contactCard = byName.get('wechat_send_contact_card');
  assert.ok(forward !== undefined && contactCard !== undefined);
  const forwardSchema = forward.output.schema as JsonSchemaNode;
  const contactCardSchema = contactCard.output.schema as JsonSchemaNode;

  const forwardValue = (operationId: unknown) => ({
    status: 'accepted',
    operationId,
    state: 'sent',
    items: [],
    idempotencyKey: 'k',
    note: 'n',
  });
  assert.deepEqual(validateJsonSchemaValue(forwardSchema, forwardValue(null)), []);
  assert.deepEqual(validateJsonSchemaValue(forwardSchema, forwardValue('op-1')), []);
  assert.ok(validateJsonSchemaValue(forwardSchema, forwardValue(7)).length > 0, 'a number is neither string nor null');

  const contactCardValue = (id: unknown, serverId: unknown, messageId: unknown) => ({
    status: 'accepted',
    send: { id, state: 'sent', serverId, messageId },
    idempotencyKey: 'k',
    note: 'n',
  });
  assert.deepEqual(validateJsonSchemaValue(contactCardSchema, contactCardValue(null, null, null)), []);
  assert.deepEqual(validateJsonSchemaValue(contactCardSchema, contactCardValue('op-1', '123', 'm-1')), []);
  assert.ok(
    validateJsonSchemaValue(contactCardSchema, contactCardValue('op-1', 123, 'm-1')).length > 0,
    'a number is neither string nor null',
  );
});
