import type { FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import type { App } from '../app.ts';
import { checkOrigin, LOGIN_COOKIE, openSession, SESSION_COOKIE, setLoginCookie, setSessionCookie, Throttle } from '../auth.ts';
import { config } from '../config.ts';
import { db, json, sql, transaction, type Row, type Tx } from '../db.ts';
import { ApiError, invalid, notFound, unauthenticated } from '../errors.ts';
import { decrypt, encrypt, fakeVerify, hashPassword, hashToken, newPairingCode, newRecoveryCode, newToken, newTotpSecret, normalizeRecoveryCode, safeEqual, sha256, verifyPassword, verifyTotp } from '../lib/crypto.ts';
import { mail } from '../mail.ts';
import { audit } from '../objects.ts';
import { Email, Id, IdParam, IsoDate, listOf, Ok, ok, Password, User } from '../schemas.ts';
import { createUser, listUsers } from '../users.ts';

const LoginResult = z.object({
  status: z.enum(['ok', 'mfa_required', 'mfa_setup_required']),
  login_token: z.string().optional().describe('Pro aplikace bez cookie. Web ho dostane i jako HttpOnly cookie.'),
  access_token: z.string().optional().describe('Jen pro zařízení: trvalý token, ukládá se do klíčenky.'),
  device_id: Id.optional(),
  recovery_codes: z.array(z.string()).optional().describe('Zobrazí se jen jednou.'),
});
const MfaSetup = z.object({ secret: z.string(), otpauth_url: z.string(), qr_svg: z.string() });
const Platform = z.enum(['ios', 'android', 'macos', 'windows', 'linux', 'other']);
const DeviceInput = z.object({ pairing_code: z.string().max(40), name: z.string().min(1).max(100), platform: Platform, app_version: z.string().max(50).optional() });
const LoginToken = z.object({ login_token: z.string().optional() });

const passwordThrottle = new Throttle(10, 15 * 60_000);
const mfaThrottle = new Throttle(10, 15 * 60_000);

async function oneTime(tx: Tx, kind: string, userId: string | null, data: Row, minutes: number, token = newToken()): Promise<string> {
  await tx.run(sql`insert into one_time_tokens (kind, token_hash, user_id, data, expires_at)
    values (${kind}, ${hashToken(token)}, ${userId}, ${json(data)}::jsonb, now() + make_interval(mins => ${minutes}::int))`);
  return token;
}
export { oneTime };

export const takeToken = (tx: Tx, kind: string, token: string) =>
  tx.one(sql`select * from one_time_tokens where kind = ${kind} and token_hash = ${hashToken(token)} and used_at is null and expires_at > now() for update`);
export const useToken = (tx: Tx, id: string) => tx.run(sql`update one_time_tokens set used_at = now() where id = ${id}`);

export async function setupPayload(email: string, secret: string) {
  const otpauth_url = `otpauth://totp/${encodeURIComponent(`ORCA NOTE:${email}`)}?secret=${secret}&issuer=${encodeURIComponent('ORCA NOTE')}`;
  return { secret, otpauth_url, qr_svg: await QRCode.toString(otpauth_url, { type: 'svg', margin: 1 }) };
}

async function replaceRecoveryCodes(tx: Tx, userId: string): Promise<string[]> {
  const codes = Array.from({ length: 10 }, newRecoveryCode);
  await tx.run(sql`delete from recovery_codes where user_id = ${userId}`);
  await tx.run(sql`insert into recovery_codes (user_id, code_hash) select ${userId}, unnest(${codes.map((c) => sha256(normalizeRecoveryCode(c)))}::text[])`);
  return codes;
}

/** Checks a TOTP or recovery code against a locked user row and marks it as used. */
async function checkSecondFactor(tx: Tx, user: Row, input: { code?: string | undefined; recovery_code?: string | undefined }): Promise<boolean> {
  if (input.code) {
    const step = verifyTotp(decrypt(user.totp_secret_enc), input.code, user.totp_last_step);
    if (step === undefined) return false;
    await tx.run(sql`update users set totp_last_step = ${step} where id = ${user.id}`);
    return true;
  }
  if (!input.recovery_code) return false;
  return (await tx.run(sql`update recovery_codes set used_at = now() where user_id = ${user.id} and code_hash = ${sha256(normalizeRecoveryCode(input.recovery_code))} and used_at is null`)) > 0;
}

async function finishLogin(tx: Tx, req: FastifyRequest, user: Row, login: Row): Promise<{ result: Row; cookie?: string }> {
  await useToken(tx, login.id);
  await tx.run(sql`update users set last_login_at = now() where id = ${user.id}`);
  const device = login.data.device as z.infer<typeof DeviceInput> | undefined;
  if (!device) {
    const s = await openSession(tx, req, user, 'web');
    await audit(tx, { userId: user.id, ip: req.ip }, 'auth.login');
    return { result: { status: 'ok' }, cookie: s.token };
  }
  const pairing = await takeToken(tx, 'pairing', device.pairing_code.toUpperCase().replace(/[^A-Z0-9]/g, ''));
  if (!pairing || pairing.user_id !== user.id) throw invalid('Párovací kód neplatí nebo patří jinému účtu.');
  await useToken(tx, pairing.id);
  const d = (await tx.one(sql`insert into devices (user_id, name, platform, app_version, last_seen_at) values (${user.id}, ${device.name}, ${device.platform}, ${device.app_version ?? null}, now()) returning id`))!;
  const s = await openSession(tx, req, user, 'device', { deviceId: d.id, name: device.name });
  await audit(tx, { userId: user.id, ip: req.ip }, 'device.paired', null, { device_id: d.id, platform: device.platform });
  return { result: { status: 'ok', access_token: s.token, device_id: d.id } };
}

const tokenOf = (req: FastifyRequest, body: { login_token?: string | undefined }) => {
  const cookie = req.cookies[LOGIN_COOKIE];
  if (!body.login_token && cookie) checkOrigin(req);
  const token = body.login_token ?? cookie;
  if (!token) throw unauthenticated('Přihlášení vypršelo, začni znovu.');
  return token;
};

async function withLogin<T>(token: string, fn: (tx: Tx, login: Row, user: Row) => Promise<T>): Promise<T> {
  return transaction(async (tx) => {
    const login = await takeToken(tx, 'login', token);
    const user = login && (await tx.one(sql`select * from users where id = ${login.user_id} and status = 'active' for update`));
    if (!login || !user) throw unauthenticated('Přihlášení vypršelo, začni znovu.');
    return fn(tx, login, user);
  });
}

export function authRoutes(app: App): void {
  const tag = { tags: ['auth'] };
  const none = { auth: 'none' as const, rateLimit: { max: 30, timeWindow: '1 minute' } };

  const start = async (reply: FastifyReply, user: Row, data: Row = {}) => {
    const token = await transaction((tx) => oneTime(tx, 'login', user.id, data, 10));
    if (!data.device) setLoginCookie(reply, token);
    return { status: user.totp_enabled_at ? ('mfa_required' as const) : ('mfa_setup_required' as const), login_token: token };
  };

  app.get('/setup/status', { config: none, schema: { ...tag, summary: 'Je server už nastavený?', response: { 200: z.object({ setup_required: z.boolean() }) } } }, async () => ({
    setup_required: !(await db.one(sql`select 1 from users limit 1`)),
  }));

  app.post('/setup', { config: none, schema: { ...tag, summary: 'Založí prvního správce; jde jen jednou', body: z.object({ setup_token: z.string(), email: Email, display_name: z.string().min(1).max(100), password: Password }), response: { 200: LoginResult } } }, async (req, reply) => {
    if (!config.setupToken || !safeEqual(sha256(req.body.setup_token), sha256(config.setupToken))) throw new ApiError(403, 'forbidden', 'Nesprávný instalační kód. Najdeš ho v souboru .env na serveru.');
    const user = await transaction(async (tx) => {
      await tx.run(sql`select pg_advisory_xact_lock(727003)`);
      if (await tx.one(sql`select 1 from users limit 1`)) throw new ApiError(409, 'already_exists', 'Server už správce má.');
      const u = await createUser(tx, { email: req.body.email, name: req.body.display_name, role: 'admin', password: req.body.password });
      await audit(tx, { userId: u.id, ip: req.ip }, 'server.setup');
      return u;
    });
    return start(reply, user);
  });

  app.post('/auth/login', { config: none, schema: { ...tag, summary: 'První krok přihlášení', description: 'Aplikace pro počítač a mobil přidá `device` s párovacím kódem a po druhém kroku dostane `access_token`.', body: z.object({ email: Email, password: z.string().max(256), device: DeviceInput.optional() }), response: { 200: LoginResult } } }, async (req, reply) => {
    const { email, password, device } = req.body;
    passwordThrottle.check(email);
    const user = await db.one(sql`select * from users where email = ${email}`);
    if (!(user ? await verifyPassword(user.password_hash, password) : await fakeVerify(password))) {
      passwordThrottle.fail(email);
      await audit(db, { userId: user?.id, ip: req.ip }, 'auth.login_failed');
      throw unauthenticated('E-mail nebo heslo nesouhlasí.');
    }
    if (user!.status !== 'active') throw new ApiError(403, 'account_blocked', 'Účet je zablokovaný. Obrať se na správce.');
    return start(reply, user!, device ? { device } : {});
  });

  app.post('/auth/mfa/setup', { config: none, schema: { ...tag, summary: 'QR kód pro první zapnutí druhého faktoru', body: LoginToken, response: { 200: MfaSetup } } }, async (req) =>
    withLogin(tokenOf(req, req.body), async (tx, login, user) => {
      if (user.totp_enabled_at) throw invalid('Druhý faktor už je zapnutý.');
      const secret = newTotpSecret();
      await tx.run(sql`update one_time_tokens set data = data || ${json({ totp: encrypt(secret) })}::jsonb where id = ${login.id}`);
      return setupPayload(user.email, secret);
    }));

  app.post('/auth/mfa/enable', { config: none, schema: { ...tag, summary: 'Potvrdí druhý faktor a dokončí přihlášení', body: LoginToken.extend({ code: z.string().regex(/^\d{6}$/) }), response: { 200: LoginResult } } }, async (req, reply) => {
    const { result, cookie } = await withLogin(tokenOf(req, req.body), async (tx, login, user) => {
      if (user.totp_enabled_at || !login.data.totp) throw invalid('Nejdřív si vyžádej nový QR kód.');
      const step = verifyTotp(decrypt(login.data.totp), req.body.code, 0);
      if (step === undefined) throw invalid('Kód nesouhlasí. Zkontroluj čas v telefonu.');
      await tx.run(sql`update users set totp_secret_enc = ${login.data.totp}, totp_enabled_at = now(), totp_last_step = ${step} where id = ${user.id}`);
      const recovery_codes = await replaceRecoveryCodes(tx, user.id);
      await audit(tx, { userId: user.id, ip: req.ip }, 'auth.mfa_enabled');
      const done = await finishLogin(tx, req, user, login);
      return { ...done, result: { ...done.result, recovery_codes } };
    });
    if (cookie) setSessionCookie(reply, cookie);
    return result as z.infer<typeof LoginResult>;
  });

  app.post('/auth/mfa/verify', { config: none, schema: { ...tag, summary: 'Druhý krok přihlášení', body: LoginToken.extend({ code: z.string().regex(/^\d{6}$/).optional(), recovery_code: z.string().max(40).optional() }), response: { 200: LoginResult } } }, async (req, reply) => {
    const outcome = await withLogin(tokenOf(req, req.body), async (tx, login, user) => {
      mfaThrottle.check(user.id);
      if (!user.totp_enabled_at) throw invalid('Druhý faktor ještě není zapnutý.');
      if (await checkSecondFactor(tx, user, req.body)) {
        mfaThrottle.clear(user.id);
        passwordThrottle.clear(user.email);
        return finishLogin(tx, req, user, login);
      }
      // The failed attempt must be stored, so this branch commits instead of throwing.
      mfaThrottle.fail(user.id);
      if (login.attempts >= 4) await useToken(tx, login.id);
      else await tx.run(sql`update one_time_tokens set attempts = attempts + 1 where id = ${login.id}`);
      await audit(tx, { userId: user.id, ip: req.ip }, 'auth.mfa_failed');
      return undefined;
    });
    if (!outcome) throw unauthenticated('Kód nesouhlasí.');
    if (outcome.cookie) setSessionCookie(reply, outcome.cookie);
    return outcome.result as z.infer<typeof LoginResult>;
  });

  app.post('/auth/step-up', { schema: { ...tag, summary: 'Znovu ověří druhý faktor před citlivou akcí (platí 10 minut)', body: z.object({ code: z.string().regex(/^\d{6}$/) }), response: { 200: Ok } } }, async (req) => {
    mfaThrottle.check(req.actor.userId);
    const passed = await transaction(async (tx) => {
      const user = (await tx.one(sql`select * from users where id = ${req.actor.userId} for update`))!;
      if (!(await checkSecondFactor(tx, user, req.body))) return false;
      await tx.run(sql`update sessions set mfa_at = now() where id = ${req.session.id}`);
      return true;
    });
    if (!passed) {
      mfaThrottle.fail(req.actor.userId);
      throw invalid('Kód nesouhlasí.');
    }
    return ok;
  });

  app.post('/auth/logout', { schema: { ...tag, response: { 200: Ok } } }, async (req, reply) => {
    await db.run(sql`update sessions set revoked_at = now() where id = ${req.session.id}`);
    reply.clearCookie(SESSION_COOKIE, { path: '/api' });
    return ok;
  });

  app.get('/auth/invites/:token', { config: none, schema: { ...tag, params: z.object({ token: z.string() }), response: { 200: z.object({ email: z.string(), expires_at: z.string() }) } } }, async (req) => {
    const row = await transaction((tx) => takeToken(tx, 'invite', req.params.token));
    if (!row) throw notFound('Pozvánka neplatí nebo vypršela.');
    return { email: row.data.email, expires_at: row.expires_at };
  });

  app.post('/auth/accept-invite', { config: none, schema: { ...tag, summary: 'Založí účet z pozvánky, pokračuje zapnutím druhého faktoru', body: z.object({ token: z.string(), display_name: z.string().min(1).max(100), password: Password }), response: { 200: LoginResult } } }, async (req, reply) => {
    const user = await transaction(async (tx) => {
      const invite = await takeToken(tx, 'invite', req.body.token);
      if (!invite) throw notFound('Pozvánka neplatí nebo vypršela.');
      const u = await createUser(tx, { email: invite.data.email, name: req.body.display_name, role: invite.data.role, password: req.body.password, quota_bytes: invite.data.quota_bytes });
      if (invite.data.workspace_id) {
        await tx.run(sql`insert into workspace_members (workspace_id, user_id, role) select id, ${u.id}, ${invite.data.workspace_role} from objects where id = ${invite.data.workspace_id} and state <> 'deleted'`);
      }
      await useToken(tx, invite.id);
      await audit(tx, { userId: u.id, ip: req.ip }, 'user.joined');
      return u;
    });
    return start(reply, user);
  });

  app.post('/auth/forgot-password', { config: none, schema: { ...tag, summary: 'Pošle odkaz na nové heslo; odpověď je vždy stejná', body: z.object({ email: Email }), response: { 200: Ok } } }, async (req) => {
    const user = await db.one(sql`select * from users where email = ${req.body.email} and status = 'active'`);
    if (user && config.smtpUrl) {
      const token = await transaction((tx) => oneTime(tx, 'password_reset', user.id, {}, 60));
      void mail(user.email, 'Nové heslo do ORCA NOTE', `Nové heslo si nastav na této adrese, platí hodinu:\n${config.publicUrl}/obnova-hesla?token=${token}\n\nPokud jsi o změnu nežádal, zprávu ignoruj.`)
        .catch((err: Error) => req.log.error({ err }, 'E-mail se nepodařilo odeslat'));
    }
    return ok;
  });

  app.post('/auth/reset-password', { config: none, schema: { ...tag, body: z.object({ token: z.string(), password: Password }), response: { 200: Ok } } }, async (req) => {
    await transaction(async (tx) => {
      const row = await takeToken(tx, 'password_reset', req.body.token);
      if (!row) throw notFound('Odkaz neplatí nebo vypršel.');
      await tx.run(sql`update users set password_hash = ${await hashPassword(req.body.password)} where id = ${row.user_id}`);
      await tx.run(sql`update sessions set revoked_at = now() where user_id = ${row.user_id} and kind = 'web' and revoked_at is null`);
      await tx.run(sql`update one_time_tokens set used_at = now() where user_id = ${row.user_id} and kind in ('password_reset','login') and used_at is null`);
      await audit(tx, { userId: row.user_id, ip: req.ip }, 'auth.password_reset');
    });
    return ok;
  });

  // ------------------------------------------------------------- own account
  const me = { tags: ['me'] };
  const Me = User.extend({ timezone: z.string(), locale: z.string(), preferences: z.record(z.string(), z.unknown()), personal_workspace_id: Id });
  const loadMe = async (id: string) => {
    const [user] = await listUsers(db, sql`u.id = ${id}`);
    return { ...user, ...(await db.one(sql`select timezone, locale, preferences, personal_workspace_id from users where id = ${id}`)) } as z.infer<typeof Me>;
  };

  app.get('/me', { schema: { ...me, response: { 200: Me } } }, (req) => loadMe(req.actor.userId));

  app.patch('/me', { schema: { ...me, body: z.object({ display_name: z.string().min(1).max(100).optional(), timezone: z.string().max(60).refine((t) => { try { new Intl.DateTimeFormat('cs', { timeZone: t }); return true; } catch { return false; } }).optional(), locale: z.string().max(10).optional(), preferences: z.record(z.string(), z.unknown()).refine((p) => JSON.stringify(p).length < 50_000).optional() }), response: { 200: Me } } }, async (req) => {
    const b = req.body;
    await db.run(sql`update users set name = coalesce(${b.display_name ?? null}, name), timezone = coalesce(${b.timezone ?? null}, timezone), locale = coalesce(${b.locale ?? null}, locale),
      preferences = preferences || ${json(b.preferences ?? {})}::jsonb where id = ${req.actor.userId}`);
    return loadMe(req.actor.userId);
  });

  app.post('/me/password', { schema: { ...me, body: z.object({ current_password: z.string().max(256), new_password: Password }), response: { 200: Ok } } }, async (req) => {
    passwordThrottle.check(req.actor.userId);
    const user = (await db.one(sql`select password_hash from users where id = ${req.actor.userId}`))!;
    if (!(await verifyPassword(user.password_hash, req.body.current_password))) {
      passwordThrottle.fail(req.actor.userId);
      throw invalid('Současné heslo nesouhlasí.');
    }
    await transaction(async (tx) => {
      await tx.run(sql`update users set password_hash = ${await hashPassword(req.body.new_password)} where id = ${req.actor.userId}`);
      await tx.run(sql`update sessions set revoked_at = now() where user_id = ${req.actor.userId} and kind = 'web' and id <> ${req.session.id} and revoked_at is null`);
      await audit(tx, req.actor, 'auth.password_changed');
    });
    return ok;
  });

  app.post('/me/mfa/setup', { config: { stepUp: true }, schema: { ...me, summary: 'Nový druhý faktor, například pro nový telefon', response: { 200: MfaSetup.extend({ setup_token: z.string() }) } } }, async (req) => {
    const secret = newTotpSecret();
    const user = (await db.one(sql`select email from users where id = ${req.actor.userId}`))!;
    return { ...(await setupPayload(user.email, secret)), setup_token: encrypt(JSON.stringify({ user: req.actor.userId, secret, until: Date.now() + 600_000 })) };
  });

  app.post('/me/mfa/enable', { config: { stepUp: true }, schema: { ...me, body: z.object({ setup_token: z.string().max(1000), code: z.string().regex(/^\d{6}$/) }), response: { 200: z.object({ recovery_codes: z.array(z.string()) }) } } }, async (req) => {
    let data: Row;
    try { data = JSON.parse(decrypt(req.body.setup_token)); } catch { throw invalid('Začni znovu novým QR kódem.'); }
    const step = data.user === req.actor.userId && data.until > Date.now() ? verifyTotp(data.secret, req.body.code, 0) : undefined;
    if (step === undefined) throw invalid('Kód nesouhlasí.');
    return transaction(async (tx) => {
      await tx.run(sql`update users set totp_secret_enc = ${encrypt(data.secret)}, totp_last_step = ${step} where id = ${req.actor.userId}`);
      await audit(tx, req.actor, 'auth.mfa_replaced');
      return { recovery_codes: await replaceRecoveryCodes(tx, req.actor.userId) };
    });
  });

  app.post('/me/mfa/recovery-codes', { config: { stepUp: true }, schema: { ...me, summary: 'Nové záchranné kódy, staré přestanou platit', response: { 200: z.object({ recovery_codes: z.array(z.string()) }) } } }, (req) =>
    transaction(async (tx) => {
      await audit(tx, req.actor, 'auth.recovery_codes_replaced');
      return { recovery_codes: await replaceRecoveryCodes(tx, req.actor.userId) };
    }));

  const SessionInfo = z.object({ id: Id, kind: z.enum(['web', 'device', 'token']), name: z.string().nullable(), scope: z.string(), device_id: Id.nullable(), ip: z.string().nullable(), user_agent: z.string().nullable(), created_at: z.string(), last_seen_at: z.string(), expires_at: z.string().nullable(), current: z.boolean() });
  app.get('/me/sessions', { schema: { ...me, response: { 200: listOf(SessionInfo) } } }, async (req) => ({
    items: (await db.query(sql`select *, id = ${req.session.id} as current from sessions where user_id = ${req.actor.userId} and revoked_at is null and (expires_at is null or expires_at > now()) order by last_seen_at desc`)) as z.infer<typeof SessionInfo>[],
  }));
  app.delete('/me/sessions/:id', { schema: { ...me, params: IdParam, response: { 200: Ok } } }, async (req) => {
    if (!(await db.run(sql`update sessions set revoked_at = now() where id = ${req.params.id} and user_id = ${req.actor.userId} and revoked_at is null`))) throw notFound();
    return ok;
  });

  app.post('/me/tokens', { config: { stepUp: true }, schema: { ...me, summary: 'Klíč pro doplněk prohlížeče, skript nebo kalendář', body: z.object({ name: z.string().min(1).max(100), scope: z.enum(['capture', 'read', 'calendar', 'full']), expires_at: IsoDate.optional() }), response: { 200: z.object({ id: Id, token: z.string(), calendar_url: z.string().optional() }) } } }, async (req) => {
    const s = await openSession(db, req, { id: req.actor.userId }, 'token', { name: req.body.name, scope: req.body.scope, days: null });
    if (req.body.expires_at) await db.run(sql`update sessions set expires_at = ${req.body.expires_at} where id = ${s.id}`);
    await audit(db, req.actor, 'token.created', null, { scope: req.body.scope });
    return { ...s, ...(req.body.scope === 'calendar' ? { calendar_url: `${config.publicUrl}/api/v1/calendar/${s.token}.ics` } : {}) };
  });

  const Device = z.object({ id: Id, name: z.string(), platform: Platform, app_version: z.string().nullable(), created_at: z.string(), last_seen_at: z.string().nullable(), current: z.boolean() });
  app.get('/me/devices', { schema: { ...me, response: { 200: listOf(Device) } } }, async (req) => ({
    items: (await db.query(sql`select *, id is not distinct from ${req.session.device_id}::uuid as current from devices where user_id = ${req.actor.userId} and revoked_at is null order by last_seen_at desc`)) as z.infer<typeof Device>[],
  }));
  app.post('/me/devices/pairing', { schema: { ...me, summary: 'Jednorázový kód a QR pro přidání zařízení (10 minut)', response: { 200: z.object({ code: z.string(), pairing_url: z.string(), qr_svg: z.string(), expires_at: z.string() }) } } }, async (req) => {
    const code = newPairingCode();
    await transaction((tx) => oneTime(tx, 'pairing', req.actor.userId, {}, 10, code));
    const pairing_url = `orcanote://pair?server=${encodeURIComponent(config.publicUrl)}&code=${code}`;
    return { code, pairing_url, qr_svg: await QRCode.toString(pairing_url, { type: 'svg', margin: 1 }), expires_at: new Date(Date.now() + 600_000).toISOString() };
  });
  app.delete('/me/devices/:id', { schema: { ...me, summary: 'Odpojí zařízení; při dalším spojení smaže svá místní data', params: IdParam, response: { 200: Ok } } }, async (req) => {
    if (!(await db.run(sql`update devices set revoked_at = now() where id = ${req.params.id} and user_id = ${req.actor.userId} and revoked_at is null`))) throw notFound();
    await audit(db, req.actor, 'device.revoked', null, { device_id: req.params.id });
    return ok;
  });
}
