import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { config } from '../config.ts';
import { db, json, sql, transaction } from '../db.ts';
import { invalid } from '../errors.ts';
import { readChanges } from '../journal.ts';
import { decrypt } from '../lib/crypto.ts';
import { classify, eventBody, TYPE_SCOPE } from './core.ts';

const SUSPEND_AFTER = 20;
const MAX_ATTEMPTS = 8;

const allowedPrivate = (host: string) => config.webhookPrivateHosts.includes(host);

/** Public targets need HTTPS. A target on a private network must be listed by the server owner in .env. */
export function checkWebhookUrl(value: string): URL {
  const url = new URL(value);
  if (url.username || url.password) throw invalid('Adresa nesmí obsahovat přihlašovací údaje.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowedPrivate(url.hostname))) throw invalid('Webhook musí používat HTTPS. Adresu ve vlastní síti povol v nastavení serveru (WEBHOOK_PRIVATE_HOSTS).');
  return url;
}

/** Resolves once and connects to exactly that address, so a changed DNS answer cannot redirect the call inside the network. */
async function resolveTarget(url: URL): Promise<{ address: string; family: number }> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const found = await lookup(host, { all: true });
  for (const a of found) {
    if (allowedPrivate(url.hostname) || ipaddr.process(a.address).range() === 'unicast') return a;
  }
  throw new Error('Cílová adresa leží v privátní síti a není povolená.');
}

export function signature(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

async function post(target: string, headers: Record<string, string>, body: string): Promise<number> {
  const url = checkWebhookUrl(target);
  const addr = await resolveTarget(url);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST', timeout: 10_000, headers: { ...headers, 'content-length': Buffer.byteLength(body) },
      lookup: (_h, opts, cb) => ((opts as { all?: boolean }).all ? (cb as unknown as (e: null, a: unknown[]) => void)(null, [addr]) : cb(null, addr.address, addr.family)),
    }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('timeout', () => req.destroy(new Error('Cíl neodpověděl do 10 sekund.')));
    req.on('error', reject);
    req.end(body);
  });
}

/** Turns new journal rows into deliveries. The payload is only a hint, content is fetched through the API. */
export async function dispatchWebhooks(): Promise<void> {
  const hooks = await db.query(sql`select w.*, c.scopes from webhooks w join integration_clients c on c.id = w.client_id
    where w.status = 'active' and c.enabled and c.revoked_at is null and coalesce((select (settings->>'integrations_enabled')::boolean from instance), false)
      and w.dispatched_sequence < (select coalesce(max(sequence), 0) from changes)`);
  for (const w of hooks) {
    const { rows, last } = await readChanges(w.dispatched_sequence, 500, { clientId: w.client_id });
    const types = Object.keys(TYPE_SCOPE).filter((t) => w.scopes.includes(TYPE_SCOPE[t]!));
    const events = (await classify(w.client_id, types, rows)).map(eventBody).filter((e) => !w.event_types.length || w.event_types.includes(e.event_type));
    await transaction(async (tx) => {
      for (const e of events) await tx.run(sql`insert into webhook_deliveries (webhook_id, sequence, payload) values (${w.id}, ${e.sequence}, ${json(e)}::jsonb) on conflict do nothing`);
      await tx.run(sql`update webhooks set dispatched_sequence = ${last} where id = ${w.id}`);
    });
  }
}

export async function deliverWebhooks(): Promise<void> {
  const due = await db.query(sql`select d.*, w.url, w.secret_enc from webhook_deliveries d join webhooks w on w.id = d.webhook_id
    where d.status = 'pending' and d.next_attempt_at <= now() + interval '1 ms' and w.status = 'active' order by d.sequence limit 50`);
  for (const d of due) {
    const body = JSON.stringify({ delivery_id: d.id, ...d.payload });
    const timestamp = Math.floor(Date.now() / 1000);
    let status: number | null = null;
    let error: string | null = null;
    try {
      status = await post(d.url, { 'content-type': 'application/json', 'user-agent': 'ORCA-NOTE-Webhook/1', 'x-orca-delivery': d.id, 'x-orca-event': d.payload.event_type, 'x-orca-signature': signature(decrypt(d.secret_enc), timestamp, body) }, body);
      if (status < 200 || status >= 300) error = `Cíl odpověděl stavem ${status}.`;
    } catch (err) {
      error = (err as Error).message.slice(0, 500);
    }
    const attempts = d.attempts + 1;
    if (!error) {
      await db.run(sql`update webhook_deliveries set status = 'delivered', attempts = ${attempts}, response_status = ${status}, error = null, delivered_at = now() where id = ${d.id}`);
      await db.run(sql`update webhooks set consecutive_failures = 0, last_success_at = now(), last_error = null where id = ${d.webhook_id}`);
      continue;
    }
    const delay = Math.min(6 * 3600, 30 * 2 ** (attempts - 1));
    await db.run(sql`update webhook_deliveries set status = ${attempts >= MAX_ATTEMPTS ? 'failed' : 'pending'}, attempts = ${attempts}, response_status = ${status}, error = ${error}, next_attempt_at = now() + make_interval(secs => ${delay}) where id = ${d.id}`);
    await db.run(sql`update webhooks set consecutive_failures = consecutive_failures + 1, last_error = ${error}, status = case when consecutive_failures + 1 >= ${SUSPEND_AFTER} then 'suspended' else status end where id = ${d.webhook_id}`);
  }
}
