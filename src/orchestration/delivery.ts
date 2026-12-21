import { stripMarkdownPreservingUrls } from '../agent/line-pure';
import { describeVoiceError } from '../voice/errors';
import { MANAGED_VOICE_QUOTA_EXHAUSTED } from '../voice/managed-quota';
import { resolveTelegramReplyFormat } from '../telegram/markdown';
import { chunkText, htmlToPlain } from '../telegram/chunks';
import { orderLineRequest } from '../shared/line-request-order';
import { toSlackMrkdwn } from '../slack/mrkdwn';
import { sendChannelSpeech } from './channel-speech';
import { SpeechDelivery } from './telegram-speech';
import { randomUUID } from 'crypto';
import type { AgentConfig } from '../types';
import { OrchestrationStore, Row } from './store';
import { sendChannelFile, ChannelFile } from './file-delivery';
import { handleLineRejection, lineRetryBackoffMs, LINE_RATE_LIMIT_MAX_ATTEMPTS } from './line-quota';

export type DeliveryOutcome = { state: 'delivered'; providerId?: string } | { state: 'failed' | 'unknown'; code: string; message?: string; speechSynthesisFailed?: boolean; retryAfterMs?: number };
export type DeliveryControl = { label: string; data: string };
export type ChannelSender = (binding: Row, text: string, deliveryId: string, file?: ChannelFile, speech?: SpeechDelivery, textFormat?: 'HTML' | 'text', controls?: DeliveryControl[]) => Promise<DeliveryOutcome>;

/** A transport receipt means provider acceptance, never that a human read it.
 * Ambiguous network failures are retained for reconciliation, not blind retry. */
export function channelSender(config: AgentConfig | (() => AgentConfig), request: typeof fetch = fetch, speechEnabled: (binding: Row, speech: SpeechDelivery) => boolean = () => true, linkedSender?: ChannelSender, pendingLineGroupSize: () => number = () => 0): ChannelSender {
  return async (binding, text, id, file, speech, textFormat, controls) => {
    const agent = typeof config === 'function' ? config() : config;
    if (speech) return sendChannelSpeech(agent, binding, speech, id, request, undefined, () => speechEnabled(binding, speech), pendingLineGroupSize);
    if (['whatsapp', 'wechat'].includes(String(binding.channel))) {
      if (!linkedSender) return {state: 'failed', code: 'DELIVERY_NOT_CONFIGURED'};
      // Question callers include plain commands for transports without native controls.
      return linkedSender(binding, text, id, file, speech, textFormat);
    }
    if (file) return sendChannelFile(agent, binding, file, id, request, undefined, pendingLineGroupSize);
    const source = String(binding.channel), chat = String(binding.chat_id), thread = String(binding.thread_key);
    let url: string, body: object;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (source === 'telegram' && agent.telegram?.botToken) {
      url = `https://api.telegram.org/bot${agent.telegram.botToken}/sendMessage`;
      const formatted = textFormat ? { sendText: text, parseMode: textFormat === 'HTML' ? 'HTML' : undefined } : resolveTelegramReplyFormat(text);
      body = { chat_id: chat, text: formatted.sendText, ...(formatted.parseMode ? { parse_mode: formatted.parseMode } : {}), ...(thread ? { message_thread_id: Number(thread) } : {}),
        ...(controls?.length ? {reply_markup: {inline_keyboard: controls.map(control => [{text: control.label, callback_data: control.data}])}} : {}) };
    } else if (source === 'discord' && agent.discord?.botToken) {
      url = `https://discord.com/api/v10/channels/${encodeURIComponent(chat)}/messages`;
      headers.Authorization = `Bot ${agent.discord.botToken}`;
      body = { content: text, nonce: id.replace(/-/g, '').slice(0, 25), enforce_nonce: true, allowed_mentions: { parse: [] },
        ...(controls?.length ? {components: Array.from({length: Math.ceil(controls.length / 5)}, (_, index) => ({type: 1,
          components: controls.slice(index * 5, index * 5 + 5).map(control => ({type: 2, style: 2, label: control.label.slice(0, 80), custom_id: control.data}))}))} : {}) };
    } else if (source === 'line' && agent.line?.channelAccessToken) {
      url = 'https://api.line.me/v2/bot/message/push';
      headers.Authorization = `Bearer ${agent.line.channelAccessToken}`; headers['X-Line-Retry-Key'] = id;
      body = { to: chat, messages: [{ type: 'text', text: textFormat === 'text' ? text : stripMarkdownPreservingUrls(text),
        ...(controls?.length ? {quickReply: {items: controls.map(control => ({type: 'action', action: {type: 'postback', label: control.label.slice(0, 20), data: control.data}}))}} : {}) }] };
    } else if (source === 'slack' && agent.slack?.botToken) {
      url = 'https://slack.com/api/chat.postMessage'; headers.Authorization = `Bearer ${agent.slack.botToken}`;
      // Agent replies (no explicit textFormat) are standard Markdown; Slack
      // renders mrkdwn (getpod#3500). An explicit 'text'/'HTML' body is sent
      // exactly as before.
      const slackMarkdown = !textFormat;
      const slackText = slackMarkdown ? toSlackMrkdwn(text) : text;
      body = { channel: chat, text: slackText, ...(thread ? { thread_ts: thread } : {}), unfurl_links: false, unfurl_media: false,
        ...(controls?.length ? {...(slackMarkdown ? {} : {mrkdwn: false}), blocks: [{type: 'section', text: {type: slackMarkdown ? 'mrkdwn' : 'plain_text', text: slackText}}, {type: 'actions',
          elements: controls.map(control => ({type: 'button', text: {type: 'plain_text', text: control.label.slice(0, 75)}, action_id: control.data, value: control.data}))}]} : {}) };
    } else if (source === 'whatsapp_cloud' && agent.whatsapp_cloud?.accessToken && agent.whatsapp_cloud.phoneNumberId) {
      url = `https://graph.facebook.com/v20.0/${encodeURIComponent(agent.whatsapp_cloud.phoneNumberId)}/messages`;
      headers.Authorization = `Bearer ${agent.whatsapp_cloud.accessToken}`;
      body = {messaging_product: 'whatsapp', to: chat, type: 'text', text: {body: text}};
    } else return { state: 'failed', code: 'DELIVERY_NOT_CONFIGURED' };
    try {
      const send = () => request(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
      let response = await (source === 'line' ? orderLineRequest(agent.id, chat, send) : send());
      if (source === 'telegram' && response.status === 400 && 'parse_mode' in body) {
        const rejection = await response.clone().json().catch(() => ({})) as {description?: string};
        if (/can't parse entities/i.test(rejection.description ?? '')) {
          // A definite parse rejection was not delivered; only this case permits a plain retry.
          const {parse_mode: _format, ...plain} = body as {parse_mode: string; text: string};
          body = {...plain, text: htmlToPlain(plain.text)};
          response = await send();
        }
      }
      if (source === 'line' && response.status === 409 && response.headers.get('x-line-accepted-request-id')) return { state: 'delivered', providerId: response.headers.get('x-line-accepted-request-id')! };
      if (source === 'line' && response.status === 429) {
        const { code, retryAfterMs } = await handleLineRejection(agent.id, agent.line!.channelAccessToken, request, response, pendingLineGroupSize);
        // Quota exhaustion and unclassified rejections stay terminal; only a confirmed
        // rate limit is worth a bounded, backed-off retry (see DeliveryOutbox.run).
        return { state: 'failed', code, retryAfterMs };
      }
      if (!response.ok) return { state: response.status >= 500 ? 'unknown' : 'failed', code: `PROVIDER_HTTP_${response.status}` };
      const result = await response.json() as { ok?: boolean; error?: unknown; messages?: Array<{id: string}>; id?: string; ts?: string; result?: { message_id?: number }; sentMessages?: Array<{ id: string }> };
      if (result.ok === false || result.error) return { state: 'failed', code: 'PROVIDER_REJECTED' };
      if (source === 'whatsapp_cloud' && !result.messages?.[0]?.id) return {state: 'unknown', code: 'PROVIDER_RECEIPT_UNKNOWN'};
      return { state: 'delivered', providerId: result.messages?.[0]?.id ?? result.id ?? result.ts ?? (result.result?.message_id === undefined ? undefined : String(result.result.message_id)) ?? result.sentMessages?.[0]?.id };
    } catch { return { state: 'unknown', code: 'PROVIDER_RECEIPT_UNKNOWN' }; }
  };
}

/** Channel notices share one provider-independent vocabulary; details stay in logs. */
export function speechFailureNotice(code: string): string {
  const diagnostic = describeVoiceError(code);
  const messages: Record<string, [string, string]> = {
    managed_credit: ['Voice reply unavailable: voice credit is used up', 'Text replies continue until the credit resets or is topped up'],
    quota: ['Voice quota exhausted', 'Try again after the quota resets'],
    daily_quota: ['Voice quota exhausted', 'Try again after the quota resets'],
    quota_or_rate_limit: ['Voice rate limit or quota reached', 'Check provider usage'],
    rate_limit: ['Voice rate limit reached', 'Try again later'],
    payment: ['Voice credits or billing required', 'Check provider billing'],
    authentication: ['Voice authentication failed', 'Check your API key'],
    permission: ['Voice access denied', 'Check provider permissions'],
    unavailable: ['Voice provider unavailable', 'Try again later'],
    credit_check: ['Could not check voice credit', 'Try again'],
    timeout: ['Voice request timed out', 'Try again later'],
    network: ['Voice connection failed', 'Try again later'],
    language: ['Voice language not supported', 'Check voice settings'],
    model: ['Voice model or voice unavailable', 'Check voice settings'],
    invalid_request: ['Voice request rejected', 'Check voice settings'],
    invalid_response: ['Voice audio could not be created', 'Try again later'],
    cancelled: ['Voice request cancelled', 'Try again'],
    unknown: ['Voice audio unavailable', 'Try again later'],
  };
  const [reason, action] = messages[diagnostic.category] ?? messages.unknown;
  return `${reason}${diagnostic.httpStatus ? ` (HTTP ${diagnostic.httpStatus})` : ''}. ${action}, or use /voice off.`;
}

export class DeliveryOutbox {
  private active?: Promise<void>;
  private activeText?: Promise<void>;
  constructor(private readonly store: OrchestrationStore, private readonly send: ChannelSender) {}
  /** Called inside the decision commit transaction. Each chunk has its own receipt. */
  enqueue(responseId: string, bindingId: string, text: string, controls?: DeliveryControl[]): void {
    const binding = this.store.get('SELECT channel FROM conversation_bindings WHERE id=?', bindingId);
    // Normalize the complete reply so Markdown delimiters never straddle chunks.
    if (binding?.channel === 'line') text = stripMarkdownPreservingUrls(text);
    let formatted = binding?.channel === 'telegram' ? resolveTelegramReplyFormat(text) : { sendText: text, parseMode: undefined };
    // Format before splitting so code fences and emphasis can span receipts.
    let chunks = binding?.channel === 'telegram'
      ? chunkText(formatted.sendText, 1900, formatted.parseMode === 'HTML')
      : Array.from(text).reduce<string[]>((parts, character) => {
        if (!parts.length || parts[parts.length - 1].length + character.length > 1900) parts.push('');
        parts[parts.length - 1] += character; return parts;
      }, []);
    if (formatted.parseMode && chunks.some(part => part.length > 1900)) {
      formatted = {sendText: htmlToPlain(formatted.sendText), parseMode: undefined};
      chunks = chunkText(formatted.sendText, 1900);
    }
    chunks = chunks.filter(part => part.length > 0);
    for (const [index, content] of chunks.entries()) {
      const id = randomUUID();
      this.store.run('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?,?)', id, responseId, null, bindingId, 'text', 'pending', null, content, null, Date.now());
      this.store.enqueue('delivery', `delivery:${responseId}:${index}`, { deliveryId: id, textFormat: binding?.channel === 'telegram' ? formatted.parseMode ?? 'text' : binding?.channel === 'line' ? 'text' : undefined, ...(controls?.length && index === chunks.length - 1 ? {controls} : {}) });
    }
    for (const file of this.store.all('SELECT * FROM task_files WHERE response_id=? ORDER BY created_at,id', responseId)) {
      const id = randomUUID();
      this.store.run('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?,?)', id, responseId, null, bindingId, String(file.kind), 'pending', null, JSON.stringify({ path: file.path, name: file.name, kind: file.kind, caption: file.caption }), null, Date.now());
      this.store.enqueue('delivery', `file:${responseId}:${file.id}`, { deliveryId: id });
    }
  }
  enqueueSpeech(responseId: string, bindingId: string, speech: SpeechDelivery): void {
    if (!speech.text.trim() || speech.text.length > 600 || speech.text.includes('```')) return;
    const key = `speech:${responseId}`;
    if (this.store.get('SELECT id FROM outbox WHERE dedup_key=?', key)) return;
    const id = randomUUID();
    this.store.run('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?,?)', id, responseId, null, bindingId, 'speech', 'pending', null, JSON.stringify(speech), null, Date.now());
    this.store.enqueue('delivery', key, { deliveryId: id });
  }
  /** Text has its own serialized lane so slow speech cannot block acknowledgements. */
  tickText(): Promise<void> {
    if (this.activeText) return this.activeText;
    this.activeText = this.run(true).finally(() => { this.activeText = undefined; });
    return this.activeText;
  }
  tick(): Promise<void> {
    const text = this.tickText();
    if (!this.active) this.active = text.then(() => this.run(false)).finally(() => { this.active = undefined; });
    return Promise.all([text, this.active]).then(() => {});
  }
  private async run(textOnly: boolean): Promise<void> {
    // Page past blocked responses without retrying ambiguous provider receipts.
    // A fixed high-water mark also bounds this tick when new work arrives mid-send.
    const ceiling = Number(this.store.get('SELECT COALESCE(MAX(rowid),0) n FROM outbox')!.n);
    let cursor = 0, sent = 0;
    while (sent < 20) {
      const rows = this.store.all("SELECT rowid AS sequence,* FROM outbox WHERE kind='delivery' AND state='pending' AND available_at<=? AND rowid>? AND rowid<=? ORDER BY rowid LIMIT 20", Date.now(), cursor, ceiling);
      if (!rows.length) break;
      for (const row of rows) {
        cursor = Number(row.sequence);
        const payload = JSON.parse(String(row.payload_json));
        const id = payload.deliveryId as string;
        const delivery = this.store.get('SELECT * FROM deliveries WHERE id=?', id)!;
        if ((delivery.modality === 'text') !== textOnly) continue;
        const binding = this.store.get('SELECT * FROM conversation_bindings WHERE id=?', delivery.binding_id)!;
        if (delivery.modality === 'speech') {
          const textRows = this.store.all("SELECT state FROM deliveries WHERE response_id=? AND modality='text'", delivery.response_id);
          if (!textRows.length || textRows.some(text => text.state === 'pending' || text.state === 'sending')) continue;
          // A permanently failed text leaves nothing for speech to follow — stop it
          // from waiting on 'delivered' forever and surface why (issue #524).
          if (textRows.some(text => text.state === 'failed' || text.state === 'unknown')) {
            this.store.transaction(() => {
              if (!this.store.get("SELECT id FROM outbox WHERE id=? AND state='pending'", row.id) || !this.store.get("SELECT id FROM deliveries WHERE id=? AND state='pending'", id)) return;
              this.store.run("UPDATE deliveries SET state='failed',updated_at=? WHERE id=?", Date.now(), id);
              this.store.run("UPDATE outbox SET state='failed',last_error=? WHERE id=?", 'TEXT_DELIVERY_FAILED', row.id);
              console.warn(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', event: 'Speech blocked by failed text delivery', agentId: this.store.agentId, channel: binding.channel, referenceId: id }));
            });
            continue;
          }
        }
        // Text must never wait behind an early speech row (including rows from older runtimes).
        const earlier = payload.speechFailureFor ? undefined : this.store.get(`SELECT id FROM deliveries WHERE response_id=? AND rowid < (SELECT rowid FROM deliveries WHERE id=?)
          AND state!='delivered' AND NOT (modality='speech' AND (state IN ('failed','unknown') OR ?!='speech')) LIMIT 1`, delivery.response_id, id, delivery.modality);
        if (earlier) continue;
        const claimed = this.store.transaction(() => {
          // The page can become stale while an earlier provider send is pending.
          // Never revive a question cancelled by an answer, snooze, or mute.
          if (!this.store.get("SELECT id FROM outbox WHERE id=? AND state='pending'", row.id)
            || !this.store.get("SELECT id FROM deliveries WHERE id=? AND state='pending'", id)) return false;
          this.store.run("UPDATE outbox SET state='processing',attempt_count=attempt_count+1 WHERE id=?", row.id);
          this.store.run("UPDATE deliveries SET state='sending' WHERE id=?", id);
          return true;
        });
        if (!claimed) continue;
        sent++;
        const attemptNumber = Number(row.attempt_count) + 1;
        const result: DeliveryOutcome = await (delivery.modality === 'speech'
          ? this.send(binding, '', id, undefined, JSON.parse(String(delivery.delivered_text)))
          : this.send(binding, delivery.modality === 'text' ? String(delivery.delivered_text) : '', id,
            delivery.modality === 'text' ? undefined : JSON.parse(String(delivery.delivered_text)), undefined, payload.textFormat, payload.controls)).catch(() => ({ state: 'unknown' as const, code: 'PROVIDER_RECEIPT_UNKNOWN' }));
        this.store.transaction(() => {
          // A rate limit (never quota exhaustion) gets a bounded, backed-off retry —
          // but only for text. Retrying a speech/file delivery re-runs TTS synthesis
          // or mints a fresh share URL from scratch (see sendChannelSpeech/
          // sendChannelFile), which is neither the "identical send" this retry
          // assumes nor free; only text's retry is a genuine resend of the same body.
          // The same deliveryId is reused as LINE's retry key either way, so a text
          // retry is never a blind replay of a stale response.
          // LINE's own Retry-After (when present) wins over the fixed schedule so a
          // longer cooldown isn't retried into early and burned for nothing.
          if (delivery.modality === 'text' && result.state !== 'delivered' && result.code === 'LINE_RATE_LIMITED' && attemptNumber < LINE_RATE_LIMIT_MAX_ATTEMPTS) {
            this.store.run("UPDATE outbox SET state='pending',available_at=?,last_error=? WHERE id=?", Date.now() + (result.retryAfterMs ?? lineRetryBackoffMs(attemptNumber)), result.code, row.id);
            this.store.run("UPDATE deliveries SET state='pending',updated_at=? WHERE id=?", Date.now(), id);
            return;
          }
          this.store.run('UPDATE deliveries SET state=?,provider_message_id=?,updated_at=? WHERE id=?', result.state, result.state === 'delivered' ? result.providerId ?? null : null, Date.now(), id);
          this.store.run('UPDATE outbox SET state=?,last_error=? WHERE id=?', result.state === 'delivered' ? 'completed' : result.state, result.state === 'delivered' ? null : result.message ? `${result.code}: ${result.message}` : result.code, row.id);
          const speech = delivery.modality === 'speech' ? JSON.parse(String(delivery.delivered_text)) as SpeechDelivery : undefined;
          if (speech && result.state === 'delivered' && String(speech.provider).startsWith('managed:')) this.store.clearVoiceCreditNotices();
          if (delivery.modality === 'text' && result.state === 'failed') this.store.releaseVoiceCreditNotice(String(delivery.response_id));
          if (speech && result.state === 'failed' && result.speechSynthesisFailed) {
            const key = `speech-failure:${id}`;
            // An empty managed wallet fails every reply until it is topped up: say so once per chat.
            if (!this.store.get('SELECT id FROM outbox WHERE dedup_key=?', key)) {
              const notify = result.code !== MANAGED_VOICE_QUOTA_EXHAUSTED
                || this.store.claimVoiceCreditNotice(String(binding.channel), String(binding.chat_id), String(binding.thread_key), 'tts', String(delivery.response_id));
              if (notify) {
                const noticeId = randomUUID();
                this.store.run('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?,?)', noticeId, delivery.response_id, null, delivery.binding_id, 'text', 'pending', null, speechFailureNotice(result.code), null, Date.now());
                this.store.enqueue('delivery', key, { deliveryId: noticeId, textFormat: 'text', speechFailureFor: id });
              }
              console.warn(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', event: 'Speech synthesis failed', agentId: this.store.agentId, channel: binding.channel, referenceId: id, provider: speech.provider, model: speech.model, code: result.code, notified: notify, ...describeVoiceError(result.code) }));
            }
          }
        });
        if (sent >= 20) break;
      }
    }
  }
}
