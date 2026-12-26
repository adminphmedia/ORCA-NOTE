import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.ts';
import { db, sql, type Db, type Row } from './db.ts';
import { ApiError, forbidden, unauthenticated } from './errors.ts';
import { hashToken, newToken } from './lib/crypto.ts';
import type { Actor } from './objects.ts';

export type Scope = 'full' | 'capture' | 'read' | 'calendar';

declare module 'fastify' {
  interface FastifyRequest { actor: Actor; session: Row }
  interface FastifyContextConfig {
    /** Default: a signed-in user. */
    auth?: 'none' | 'user' | 'admin' | 'integration';
    /** Requires a second-factor check within the last 10 minutes. */
    stepUp?: boolean;
    /** Narrow token scopes that may also use this route. */
    scopes?: Scope[];
  }
}

export const SESSION_COOKIE = 'orca_session';
export const LOGIN_COOKIE = 'orca_login';
const WEB_DAYS = 30;
const STEP_UP_MINUTES = 10;

const cookieOptions = (maxAge: number) => ({ path: '/api', httpOnly: true, secure: config.secureCookies, sameSite: 'lax' as const, maxAge });

export function setLoginCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(LOGIN_COOKIE, token, cookieOptions(600));
}

export async function openSession(tx: Db, req: FastifyRequest, user: Row, kind: 'web' | 'device' | 'token', extra: { deviceId?: string; name?: string; scope?: Scope; days?: number | null } = {}): Promise<{ id: string; token: string }> {
  const token = newToken(kind === 'web' ? '' : 'onu_');
  const days = extra.days === undefined ? (kind === 'web' ? WEB_DAYS : null) : extra.days;
  const row = (await tx.one(sql`insert into sessions (user_id, kind, device_id, name, scope, token_hash, ip, user_agent, expires_at)
    values (${user.id}, ${kind}, ${extra.deviceId ?? null}, ${extra.name ?? null}, ${extra.scope ?? 'full'}, ${hashToken(token)}, ${req.ip}, ${(req.headers['user-agent'] ?? '').slice(0, 300)},
      now() + make_interval(days => ${days}::int)) returning id`))!;
  return { id: row.id, token };
}

export function setSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, cookieOptions(WEB_DAYS * 86400));
  reply.clearCookie(LOGIN_COOKIE, { path: '/api' });
}

/** Cookies are sent by the browser on its own, so a state change must prove it comes from our own page. */
export function checkOrigin(req: FastifyRequest): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const origin = req.headers.origin;
  if (origin ? config.allowedOrigins.includes(origin) : req.headers['sec-fetch-site'] === 'same-origin') return;
  throw new ApiError(403, 'bad_origin', 'Požadavek nepřišel z webu ORCA NOTE.');
}

export async function loadSession(token: string): Promise<Row | undefined> {
  return db.one(sql`select s.*, u.role, u.status, u.totp_enabled_at, d.revoked_at as device_revoked_at from sessions s join users u on u.id = s.user_id left join devices d on d.id = s.device_id
    where s.token_hash = ${hashToken(token)}`);
}

export async function authenticate(req: FastifyRequest): Promise<void> {
  const rules = req.routeOptions.config;
  if (rules.auth === 'none' || rules.auth === 'integration') return;
  const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const token = bearer ?? req.cookies[SESSION_COOKIE];
  if (!token) throw unauthenticated();
  const s = await loadSession(token);
  if (s?.device_revoked_at) throw new ApiError(401, 'device_revoked', 'Toto zařízení bylo odpojeno.', { wipe_local_data: true });
  if (!s || s.revoked_at || (s.expires_at && s.expires_at < new Date().toISOString())) throw unauthenticated('Přihlášení vypršelo.');
  if (s.status !== 'active') throw new ApiError(403, 'account_blocked', 'Účet je zablokovaný.');
  if (!s.totp_enabled_at) throw unauthenticated('Nejdřív zapni druhý faktor.');
  if (!bearer) checkOrigin(req);
  if (s.scope !== 'full') {
    const readOnly = s.scope === 'read' && req.method === 'GET' && rules.auth !== 'admin' && !rules.stepUp;
    if (!readOnly && !rules.scopes?.includes(s.scope)) throw forbidden('Tento klíč na tuto akci nestačí.');
  }
  if (rules.auth === 'admin' && s.role !== 'admin') throw forbidden('Tato část je jen pro správce.');
  if (rules.stepUp && Date.parse(s.mfa_at) < Date.now() - STEP_UP_MINUTES * 60_000) {
    throw new ApiError(403, 'step_up_required', 'Pro tuto akci znovu zadej kód z ověřovací aplikace.');
  }
  req.session = s;
  req.actor = { userId: s.user_id, role: s.role, sessionId: s.id, ip: req.ip };
  if (Date.parse(s.last_seen_at) < Date.now() - 60_000) {
    await db.run(sql`update sessions set last_seen_at = now(), ip = ${req.ip} where id = ${s.id}`);
    if (s.device_id) await db.run(sql`update devices set last_seen_at = now() where id = ${s.device_id}`);
  }
}

/** Slows down guessing for one key (account, client). In memory: the API runs as a single process. */
export class Throttle {
  private readonly hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }
  private recent(key: string): number[] {
    const list = (this.hits.get(key) ?? []).filter((t) => t > Date.now() - this.windowMs);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }
  check(key: string): void {
    if (this.recent(key).length >= this.max) throw new ApiError(429, 'rate_limited', 'Příliš mnoho pokusů. Zkus to za chvíli znovu.');
  }
  fail(key: string): void {
    if (this.hits.size > 10_000) this.hits.clear();
    this.hits.set(key, [...this.recent(key), Date.now()]);
  }
  clear(key: string): void {
    this.hits.delete(key);
  }
}
