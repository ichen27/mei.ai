import { isIP } from 'node:net';

// The media host may be a separate worker. Only the API serves the TwiML routes.
export function twilioCallbackOrigin(env: NodeJS.ProcessEnv): string | null {
  const value = env.TWILIO_CALLBACK_ORIGIN?.trim();
  if (!value && !env.TWILIO_ACCOUNT_SID && !env.TWILIO_AUTH_TOKEN) return null;

  const invalid = new Error('TWILIO_CALLBACK_ORIGIN must be the public HTTPS origin of the TwiML API');
  if (!value || !/^https:\/\/[^/?#\\\s]+\/?$/i.test(value) || !URL.canParse(value)) throw invalid;
  const url = new URL(value);
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash || !host.includes('.') || isIP(host) ||
      /\.(localhost|local|internal)$/.test(host)) throw invalid;
  return url.origin;
}
