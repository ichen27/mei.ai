import WebSocket from 'ws';
import { safeLog } from '../logger.js';
import { twilioToOpenAI, openAIToTwilio } from './call-audio.js';
import { CallToolHandler } from './call-tools.js';
import { buildSystemPrompt, buildToolDefinitions } from './call-prompt.js';

export interface CallSessionConfig {
  streamSid: string;
  callSid: string;
  storeId: string;
  storeName: string;
  callerPhone: string;
  apiBaseUrl: string;
  callbackOrigin: string | null;
  internalApiKey: string;
  openaiApiKey: string;
  openaiModel: string;
  openaiVoice: string;
  twilioAccountSid: string;
  twilioAuthToken: string;
}

interface WsFrame {
  event?: string;
  type?: string;
  media: { payload: string };
  delta: string;
  call_id: string;
  name: string;
  arguments: string;
}

export class CallSession {
  readonly callSid: string;
  readonly storeId: string;
  private openaiWs: WebSocket | null = null;
  private twilioWs: WebSocket | null = null;
  private toolHandler: CallToolHandler;
  private config: CallSessionConfig;
  private startedAt = Date.now();
  private closed = false;
  private redirecting = false;

  constructor(config: CallSessionConfig) {
    this.config = config;
    this.callSid = config.callSid;
    this.storeId = config.storeId;
    this.toolHandler = new CallToolHandler({
      apiBaseUrl: config.apiBaseUrl,
      internalApiKey: config.internalApiKey,
      storeId: config.storeId,
      callerPhone: config.callerPhone,
      callSid: config.callSid
    });
  }

  buildSessionUpdate(): {
    type: 'session.update';
    session: Record<string, unknown>;
  } {
    return {
      type: 'session.update',
      session: {
        model: this.config.openaiModel,
        modalities: ['text', 'audio'],
        voice: this.config.openaiVoice,
        input_audio_format: 'pcm16',
        output_audio_format: 'pcm16',
        input_audio_transcription: { model: 'whisper-1' },
        turn_detection: { type: 'server_vad' },
        tools: buildToolDefinitions(),
        instructions: buildSystemPrompt(this.config.storeName)
      }
    };
  }

  start(twilioSocket: WebSocket): void {
    this.twilioWs = twilioSocket;

    const openaiUrl = `wss://api.openai.com/v1/realtime?model=${this.config.openaiModel}`;
    this.openaiWs = new WebSocket(openaiUrl, {
      headers: {
        'Authorization': `Bearer ${this.config.openaiApiKey}`,
        'OpenAI-Beta': 'realtime=v1'
      }
    });

    this.openaiWs.on('open', () => {
      safeLog('info', 'openai_ws_connected', { callSid: this.callSid });
      this.openaiWs!.send(JSON.stringify(this.buildSessionUpdate()));
    });

    this.openaiWs.on('message', (data) => {
      this.handleOpenAIMessage(data.toString());
    });

    this.openaiWs.on('error', () => {
      safeLog('error', 'openai_ws_error', {
        callSid: this.callSid
      });
      void this.handleOpenAIFailure();
    });

    this.openaiWs.on('close', () => {
      safeLog('info', 'openai_ws_closed', { callSid: this.callSid });
      if (!this.closed && !this.redirecting) this.cleanup('openai_disconnect');
    });

    twilioSocket.on('message', (data) => {
      this.handleTwilioMessage(data.toString());
    });

    twilioSocket.on('close', () => {
      safeLog('info', 'twilio_ws_closed', { callSid: this.callSid });
      this.cleanup('caller_hangup');
    });

    twilioSocket.on('error', () => {
      safeLog('error', 'twilio_ws_error', {
        callSid: this.callSid
      });
      this.cleanup('twilio_error');
    });

    safeLog('info', 'call_started', {
      callSid: this.callSid,
      storeId: this.storeId
    });
  }

  private parseFrame(raw: string, source: string): WsFrame | null {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // fall through to the log below
    }
    safeLog('warn', 'ws_frame_invalid', { callSid: this.callSid, source });
    return null;
  }

  private handleTwilioMessage(raw: string): void {
    const msg = this.parseFrame(raw, 'twilio');
    if (!msg) return;

    if (msg.event === 'media' && this.openaiWs?.readyState === WebSocket.OPEN) {
      const pcmBase64 = twilioToOpenAI(msg.media.payload);
      this.openaiWs.send(JSON.stringify({
        type: 'input_audio_buffer.append',
        audio: pcmBase64
      }));
    }

    if (msg.event === 'stop') {
      this.cleanup('twilio_stop');
    }
  }

  private handleOpenAIMessage(raw: string): void {
    const msg = this.parseFrame(raw, 'openai');
    if (!msg) return;

    if (msg.type === 'response.audio.delta' && this.twilioWs?.readyState === WebSocket.OPEN) {
      const mulawBase64 = openAIToTwilio(msg.delta);
      this.twilioWs.send(JSON.stringify({
        event: 'media',
        streamSid: this.config.streamSid,
        media: { payload: mulawBase64 }
      }));
    }

    if (msg.type === 'response.function_call_arguments.done') {
      this.handleFunctionCall(msg.call_id, msg.name, msg.arguments);
    }
  }

  private async handleFunctionCall(callId: string, name: string, argsJson: string): Promise<void> {
    safeLog('info', 'tool_called', {
      callSid: this.callSid,
      tool: buildToolDefinitions().some((tool) => tool.name === name) ? name : 'unknown'
    });

    let result = await this.toolHandler.execute(name, argsJson);
    if (name === 'transfer_to_staff') {
      const requested = await this.updateCall('transfer');
      result = requested
        ? JSON.stringify({ status: 'transferring' })
        : JSON.stringify({ error: 'TRANSFER_FAILED' });
    }

    if (this.openaiWs?.readyState === WebSocket.OPEN) {
      this.openaiWs.send(JSON.stringify({
        type: 'conversation.item.create',
        item: {
          type: 'function_call_output',
          call_id: callId,
          output: result
        }
      }));

      this.openaiWs.send(JSON.stringify({ type: 'response.create' }));
    }

    if (name === 'end_call') {
      await this.updateCall('hangup');
    }
  }

  private async updateCall(kind: 'hangup' | 'transfer' | 'error_redirect'): Promise<boolean> {
    const fail = async (category: 'configuration' | 'network' | 'http', status?: number) => {
      safeLog('error', `twilio_${kind}_failed`, { callSid: this.callSid, category, status });
      if (kind !== 'hangup') await this.toolHandler.reportRedirectFailure(kind, category, status);
      return false;
    };
    const body = new URLSearchParams();
    if (kind === 'hangup') {
      body.set('Status', 'completed');
    } else {
      if (!this.config.callbackOrigin) return fail('configuration');
      const path = kind === 'transfer' ? 'twiml-transfer' : 'twiml-error';
      const callback = new URL(`/api/telephony/${path}`, this.config.callbackOrigin);
      if (kind === 'transfer') callback.searchParams.set('store_id', this.storeId);
      body.set('Url', callback.href);
    }

    const { twilioAccountSid, twilioAuthToken } = this.config;
    const url = `https://api.twilio.com/2010-04-01/Accounts/${twilioAccountSid}/Calls/${this.callSid}.json`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: body.toString(),
        signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) return fail('http', response.status);
      return true;
    } catch {
      return fail('network');
    }
  }

  private async handleOpenAIFailure(): Promise<void> {
    if (this.closed || this.redirecting) return;
    this.redirecting = true;
    try {
      await this.updateCall('error_redirect');
    } finally {
      this.cleanup('openai_failure');
    }
  }

  cleanup(reason: string): void {
    if (this.closed) return;
    this.closed = true;

    const durationMs = Date.now() - this.startedAt;
    safeLog('info', 'call_ended', {
      callSid: this.callSid,
      storeId: this.storeId,
      duration_ms: durationMs,
      reason
    });

    if (this.openaiWs && this.openaiWs.readyState === WebSocket.OPEN) {
      this.openaiWs.close();
    }
    if (this.twilioWs && this.twilioWs.readyState === WebSocket.OPEN) {
      this.twilioWs.close();
    }
  }
}
