/**
 * getpod#3500 — agent Markdown must reach Slack as mrkdwn.
 * getpod#3499 — the ⏳ ack reaction must clear when a reply goes out through
 * the runner's auto-forward path (not only via the slack_reply tool).
 */
import { toSlackMrkdwn } from '../../src/slack/mrkdwn';
import { channelSender } from '../../src/orchestration/delivery';
import type { AgentConfig } from '../../src/types';

describe('toSlackMrkdwn', () => {
  test.each([
    ['**bold**', '*bold*'],
    ['__bold__', '*bold*'],
    ['*italic*', '_italic_'],
    ['_italic_', '_italic_'],
    ['~~gone~~', '~gone~'],
    ['see [the docs](https://getpod.ai/docs)', 'see <https://getpod.ai/docs|the docs>'],
    ['- **Code:** write and review', '• *Code:* write and review'],
    ['* item', '• item'],
    ['  + nested', '  • nested'],
    ['## What I can do', '*What I can do*'],
    ['# **Already bold** heading', '*Already bold heading*'],
    ['a < b && c > d', 'a &lt; b &amp;&amp; c &gt; d'],
    ['snake_case_name stays', 'snake_case_name stays'],
    ['5 * 3 = 15', '5 * 3 = 15'],
    ['plain text', 'plain text'],
  ])('%s', (input, want) => {
    expect(toSlackMrkdwn(input)).toBe(want);
  });

  test('inline code and fenced blocks are left alone (escaped only)', () => {
    expect(toSlackMrkdwn('run `npm **x**` now')).toBe('run `npm **x**` now');
    const md = ['```ts', 'const a = **b** < c;', '```', '**after**'].join('\n');
    expect(toSlackMrkdwn(md)).toBe(['```', 'const a = **b** &lt; c;', '```', '*after*'].join('\n'));
  });

  test('a multi-line agent intro renders cleanly', () => {
    const md = 'Hi! I can help with:\n- **Code:** write, debug\n- **Browser:** browse sites';
    expect(toSlackMrkdwn(md)).toBe('Hi! I can help with:\n• *Code:* write, debug\n• *Browser:* browse sites');
  });
});

describe('orchestration Slack delivery', () => {
  const agent = { slack: { botToken: 'fixture' } } as AgentConfig;
  const binding = { channel: 'slack', chat_id: 'C1', thread_key: '' };
  const okResponse = () => new Response(JSON.stringify({ ok: true, ts: '1.2' }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  test('an agent reply (no explicit format) is converted to mrkdwn', async () => {
    const request = jest.fn(async () => okResponse());
    await channelSender(agent, request as unknown as typeof fetch)(binding as never, '**hi** [x](https://a.b)', 'id-1');
    const body = JSON.parse((request.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.text).toBe('*hi* <https://a.b|x>');
  });

  test("an explicit 'text' body is sent unchanged", async () => {
    const request = jest.fn(async () => okResponse());
    await channelSender(agent, request as unknown as typeof fetch)(binding as never, '**literal**', 'id-2', undefined, undefined, 'text');
    const body = JSON.parse((request.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.text).toBe('**literal**');
  });
});

describe('runner auto-forward to Slack', () => {
  async function makeRunner() {
    const { AgentRunner } = await import('../../src/agent/runner');
    const postMessage = jest.fn(async () => ({ ok: true }));
    const removeReaction = jest.fn(async () => {});
    const runner = Object.assign(Object.create(AgentRunner.prototype), {
      slackOutbound: { postMessage, removeReaction },
      slackThreadTs: new Map<string, string>(),
      slackAckTs: new Map<string, string>([['C1', '111.222']]),
      logger: { warn: jest.fn() },
      channelFor: () => 'slack',
    });
    return { runner, postMessage, removeReaction };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  test('posts mrkdwn and clears the ⏳ ack once the reply is posted', async () => {
    const { runner, postMessage, removeReaction } = await makeRunner();
    runner.writeAutoForward('C1', '- **Code:** yes');
    await flush();
    expect(postMessage).toHaveBeenCalledWith('C1', '• *Code:* yes', undefined);
    expect(removeReaction).toHaveBeenCalledWith('C1', '111.222');
    expect(runner.slackAckTs.has('C1')).toBe(false);
  });

  test('a failed post leaves the ⏳ in place', async () => {
    const { runner, postMessage, removeReaction } = await makeRunner();
    postMessage.mockResolvedValueOnce({ ok: false } as never);
    runner.writeAutoForward('C1', 'hello');
    await flush();
    expect(removeReaction).not.toHaveBeenCalled();
    expect(runner.slackAckTs.get('C1')).toBe('111.222');
  });
});
