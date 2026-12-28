import type { Fetch } from './engine.ts';

/** Message meant for the user. */
export class PairingError extends Error {}

/** Reads `orcanote://pair?server=…&code=…`, the address behind the QR code on the web. */
export function parsePairing(text: string): { server: string; code: string } | undefined {
  const m = /^orcanote:\/\/pair\/?\?(.+)$/i.exec(text.trim());
  const q = new URLSearchParams(m?.[1] ?? '');
  const server = q.get('server');
  return m && server && /^https?:\/\//i.test(server) ? { server, code: q.get('code') ?? '' } : undefined;
}

export function cleanServer(input: string): string {
  const text = input.trim();
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`); } catch { throw new PairingError('Adresa serveru není správně.'); }
  const here = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && here)) throw new PairingError('Adresa serveru musí začínat https://, aby heslo nešlo po síti čitelně.');
  if (!url.hostname || url.username || url.password) throw new PairingError('Adresa serveru není správně.');
  return url.origin;
}

async function call(fetch: Fetch, url: string, init: RequestInit = {}): Promise<Record<string, any>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    if (/ERR_CERT|certificate/i.test(String((err as Error).message))) throw new PairingError('Certifikátu serveru tento počítač nevěří. Zkontroluj adresu, nebo do počítače nainstaluj certifikát serveru.');
    throw new PairingError('Server se neozval. Zkontroluj adresu a připojení.');
  }
  const body = (await res.json().catch(() => null)) as Record<string, any> | null;
  if (res.ok && body) return body;
  throw new PairingError(body?.error?.message ?? 'Na této adrese neodpovídá server ORCA NOTE.');
}
const post = (fetch: Fetch, url: string, body: unknown) => call(fetch, url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** First step. Returns the short-lived token for the second one. */
export async function signIn(fetch: Fetch, server: string, f: { email: string; password: string; code: string; name: string; platform: string; version: string }): Promise<string> {
  const code = (parsePairing(f.code)?.code ?? f.code).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!code) throw new PairingError('Zadej párovací kód.');
  const info = await call(fetch, `${server}/api/v1/system/info`);
  if (!Array.isArray(info.features) || !info.features.includes('offline_sync')) throw new PairingError('Na této adrese neodpovídá server ORCA NOTE, nebo je jeho verze příliš stará.');
  const r = await post(fetch, `${server}/api/v1/auth/login`, { email: f.email, password: f.password, device: { pairing_code: code, name: f.name, platform: f.platform, app_version: f.version } });
  if (r.status === 'mfa_setup_required') throw new PairingError('Nejdřív se přihlas na webu a zapni si tam druhý faktor.');
  return r.login_token as string;
}

export async function verify(fetch: Fetch, server: string, login_token: string, text: string): Promise<{ token: string; device_id: string; user_id: string; instance_id: string }> {
  const code = text.replace(/\s/g, '');
  const r = await post(fetch, `${server}/api/v1/auth/mfa/verify`, { login_token, ...(/^\d{6}$/.test(code) ? { code } : { recovery_code: text.trim() }) });
  if (!r.access_token) throw new PairingError('Server počítač nespároval. Začni znovu.');
  const [me, info] = await Promise.all([call(fetch, `${server}/api/v1/me`, { headers: { authorization: `Bearer ${r.access_token}` } }), call(fetch, `${server}/api/v1/system/info`)]);
  return { token: r.access_token, device_id: r.device_id, user_id: me.id, instance_id: info.instance_id };
}
