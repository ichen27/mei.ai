import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallSession } from '../src/workers/call-session.js';
import { twilioCallbackOrigin } from '../src/workers/callback-origin.js';

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('pino', () => ({ default: () => log }));
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
  }};
});

const privateText = 'private-fixture-body +15555550100 fixture@example.test secret-token';
const origin = 'https://voice.example.test';
const local = 'http://localhost:3000';
const env = { TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'secret-token' };

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Twilio public callbacks', () => {
  it('allows local operation without Twilio and normalizes a public API origin', () => {
    expect(twilioCallbackOrigin({})).toBeNull();
    expect(twilioCallbackOrigin({ ...env, TWILIO_CALLBACK_ORIGIN: origin + '/' })).toBe(origin);
  });

  it.each(['', 'localhost', 'http://voice.example.test', 'https://localhost:3000',
    'https://127.0.0.1', 'https://voice.example.test/..', 'https://worker.internal', 'https://user:password@voice.example.test',
    origin + '/other', origin + '?token=test', origin + '#fragment'])('rejects %s when enabled', (value) => {
    expect(() => twilioCallbackOrigin({ ...env, TWILIO_CALLBACK_ORIGIN: value })).toThrow('TWILIO_CALLBACK_ORIGIN');
  });

  it.each([
    ['transfer', 'http'], ['transfer', 'network'], ['transfer', 'ok'],
    ['error_redirect', 'http'], ['error_redirect', 'network'], ['error_redirect', 'ok']
  ])('uses public TwiML and reports %s / %s without exposing the call', async (kind, outcome) => {
    const events: Array<{ event_type: string; payload: Record<string, unknown> }> = [];
    const callbacks: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      if (url === local + '/api/internal/call-events') {
        events.push(JSON.parse(String(options.body)));
        return Response.json({ id: events.length }, { status: 201 });
      }
      callbacks.push(new URLSearchParams(String(options.body)).get('Url') ?? '');
      if (outcome === 'network') throw new Error(privateText);
      return new Response(privateText, { status: outcome === 'http' ? 503 : 200 });
    }));

    const session = new CallSession({
      streamSid: 'MZfixture', callSid: 'CAfixture', storeId: 'store&one', storeName: 'Fixture',
      callerPhone: '+15555550100', apiBaseUrl: local,
      callbackOrigin: twilioCallbackOrigin({ ...env, TWILIO_CALLBACK_ORIGIN: origin }),
      internalApiKey: 'private-key', openaiApiKey: 'provider-key', openaiModel: 'test',
      openaiVoice: 'test', twilioAccountSid: env.TWILIO_ACCOUNT_SID, twilioAuthToken: env.TWILIO_AUTH_TOKEN
    });
    const media = Object.assign(new EventEmitter(), { readyState: 1, close: vi.fn() });
    session.start(media as unknown as WebSocket);
    const model = session['openaiWs']!;
    const transfer = kind === 'transfer';
    if (transfer) {
      model.emit('message', JSON.stringify({
        type: 'response.function_call_arguments.done', name: 'transfer_to_staff',
        call_id: 'tool-id', arguments: JSON.stringify({ reason: privateText })
      }));
      await vi.waitFor(() => expect(model.send).toHaveBeenCalledTimes(2));
      const sent = String(vi.mocked(model.send).mock.calls[0]![0]);
      expect(sent).toContain(outcome === 'ok' ? 'transferring' : 'TRANSFER_FAILED');
    } else {
      model.emit('error', new Error(privateText));
      model.emit('close');
      expect(media.close).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(media.close).toHaveBeenCalledOnce());
    }
    expect(callbacks).toEqual([origin + '/api/telephony/' +
      (transfer ? 'twiml-transfer?store_id=store%26one' : 'twiml-error')]);
    const failed = events.filter((event) => event.event_type.endsWith('Failed'));
    if (outcome === 'ok') {
      expect(failed).toHaveLength(0);
    } else {
      expect(failed).toHaveLength(1);
      expect(failed[0]?.event_type).toBe(transfer ? 'CallHandoffFailed' : 'CallFallbackFailed');
      expect(failed[0]?.payload).toEqual(outcome === 'http' ? { category: 'http', status: 503 } : { category: 'network' });
      expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ callSid: 'CAfixture', category: outcome }), `twilio_${kind}_failed`
      );
    }
    const logs = JSON.stringify(Object.values(log).map((fn) => fn.mock.calls));
    expect(logs).not.toMatch(/private-fixture-body|15555550100|fixture@example|secret-token|private-key|provider-key/);
    expect(logs).not.toContain(Buffer.from('ACtest:secret-token').toString('base64'));
  });
});
