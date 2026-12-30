import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import { MAX_SDK_ERROR_TEXT, boundOutgoing, logMeta, maskOutgoing } from '../../src/mask.js';

const secret = 'tok_secret_value_9f3a';

/** A transport whose send records what reaches it. */
function fakeTransport() {
  const sent = vi.fn(async (_message: JSONRPCMessage, _options?: unknown) => {});
  const transport = {
    start: async () => {},
    close: async () => {},
    send: sent,
  } as unknown as Transport;
  return { transport, sent };
}

describe('maskOutgoing', () => {
  it('masks an error response and leaves its id and code alone', async () => {
    const { transport, sent } = fakeTransport();
    maskOutgoing(transport, [secret]);
    await transport.send({
      jsonrpc: '2.0',
      id: secret,
      error: { code: -32602, message: `x ${secret}`, data: { note: secret } },
    } as JSONRPCMessage);
    expect(sent).toHaveBeenCalledTimes(1);
    const recorded = sent.mock.calls[0][0] as {
      id: unknown;
      error: { code: unknown; message: string; data: unknown };
    };
    expect(recorded.id).toBe(secret);
    expect(recorded.error.code).toBe(-32602);
    const { id: _id, ...rest } = recorded;
    expect(JSON.stringify(rest)).not.toContain(secret);
    expect(recorded.error.message).toContain('[redacted]');
  });

  it('masks the text of an error result', async () => {
    const { transport, sent } = fakeTransport();
    maskOutgoing(transport, [secret]);
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: `a ${secret}` }], isError: true },
    } as JSONRPCMessage);
    const recorded = sent.mock.calls[0][0] as {
      result: { content: Array<{ text: string }>; isError: boolean };
    };
    expect(recorded.result.content[0].text).toBe('a [redacted]');
    expect(recorded.result.isError).toBe(true);
  });

  it('leaves the percent escapes in the text of an error result as they are', async () => {
    const { transport, sent } = fakeTransport();
    const text = JSON.stringify({
      error: { message: 'bad tok%5Fsecret_value_9f3a near %22x%22' },
    });
    maskOutgoing(transport, [secret]);
    await transport.send({
      jsonrpc: '2.0',
      id: 6,
      result: { content: [{ type: 'text', text }], isError: true },
    } as JSONRPCMessage);
    const recorded = sent.mock.calls[0][0] as {
      result: { content: Array<{ text: string }> };
    };
    expect(recorded.result.content[0].text).toBe(text);
  });

  it('passes every other message on as the same object', async () => {
    const { transport, sent } = fakeTransport();
    maskOutgoing(transport, [secret]);
    const messages = [
      { jsonrpc: '2.0', id: 2, result: { tools: [{ name: `x${secret}` }] } },
      { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'ok' }] } },
      { jsonrpc: '2.0', method: 'notifications/message', params: { data: 'x' } },
    ] as JSONRPCMessage[];
    for (const message of messages) await transport.send(message);
    expect(sent).toHaveBeenCalledTimes(3);
    messages.forEach((message, i) => {
      expect(sent.mock.calls[i][0]).toBe(message);
    });
  });

  it('forwards the send options', async () => {
    const { transport, sent } = fakeTransport();
    maskOutgoing(transport, [secret]);
    const options = { relatedRequestId: 1 };
    await transport.send({ jsonrpc: '2.0', id: 4, result: {} } as JSONRPCMessage, options);
    expect(sent.mock.calls[0][1]).toBe(options);
  });

  it('with no token leaves the transport as it is', () => {
    const { transport } = fakeTransport();
    const before = transport.send;
    maskOutgoing(transport, []);
    expect(transport.send).toBe(before);
  });

  it('twice on one transport masks once', async () => {
    const { transport, sent } = fakeTransport();
    maskOutgoing(transport, [secret]);
    maskOutgoing(transport, [secret]);
    await transport.send({
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32602, message: `x ${secret}` },
    } as JSONRPCMessage);
    expect(sent).toHaveBeenCalledTimes(1);
    const recorded = sent.mock.calls[0][0] as { error: { message: string } };
    expect(recorded.error.message).toBe('x [redacted]');
  });

  it('a second patch on one transport replaces the first', async () => {
    const { transport, sent } = fakeTransport();
    maskOutgoing(transport, ['acct_password_9f3a']);
    maskOutgoing(transport, [secret]);
    await transport.send({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32602, message: `x acct_password_9f3a ${secret}` },
    } as JSONRPCMessage);
    expect(sent).toHaveBeenCalledTimes(1);
    const recorded = sent.mock.calls[0][0] as { error: { message: string } };
    expect(recorded.error.message).toBe('x acct_password_9f3a [redacted]');
  });
});

describe('logMeta', () => {
  it('hides a value under a key that is secret-named only through the token', () => {
    const secret2 = 'acct_password_9f3a';
    const text = JSON.stringify(logMeta({ [`x${secret2}`]: 'plain-value-1', n: 5 }, [secret2]));
    expect(text).not.toContain(secret2);
    expect(text).not.toContain('plain-value-1');
  });
});

describe('boundOutgoing', () => {
  it('truncates oversized plain-text SDK error results to MAX_SDK_ERROR_TEXT', async () => {
    const { transport, sent } = fakeTransport();
    boundOutgoing(transport);
    await transport.send({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: `MCP error -32602: ${'x'.repeat(25_000)}` }],
        isError: true,
      },
    } as JSONRPCMessage);
    const recorded = sent.mock.calls[0][0] as {
      result: { content: Array<{ text: string }> };
    };
    expect(recorded.result.content[0].text.length).toBeLessThanOrEqual(MAX_SDK_ERROR_TEXT);
    expect(recorded.result.content[0].text.endsWith(' [truncated]')).toBe(true);
  });

  it('replaces an oversized structured JSON error with valid bounded JSON instead of slicing it', async () => {
    const { transport, sent } = fakeTransport();
    boundOutgoing(transport);
    maskOutgoing(transport, ['e']);
    // Masking a short token like 'e' expands a near-400K JSON error past MAX_TOOL_TEXT.
    const nearLimitJson = JSON.stringify({ error: { code: 'ERR', message: 'e'.repeat(100_000) } });
    await transport.send({
      jsonrpc: '2.0',
      id: 2,
      result: { content: [{ type: 'text', text: nearLimitJson }], isError: true },
    } as JSONRPCMessage);
    const recorded = sent.mock.calls[0][0] as {
      result: { content: Array<{ text: string }> };
    };
    const text = recorded.result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(400_000);
    const parsed = JSON.parse(text) as { error: { code: string } };
    expect(parsed.error.code).toBe('RESULT_TOO_LARGE');
  });
});
