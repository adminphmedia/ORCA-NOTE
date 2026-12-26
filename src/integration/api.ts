import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { App } from '../app.ts';
import { Throttle } from '../auth.ts';
import { API_VERSION, VERSION } from '../config.ts';
import { db, sql, type Row, type Sql } from '../db.ts';
import { ApiError, forbidden, invalid, notFound, unauthenticated } from '../errors.ts';
import { sendBlob } from '../files.ts';
import { decodeCursor, encodeCursor, head, readChanges } from '../journal.ts';
import { hashToken, newToken, safeEqual, sha256, sign, unsign } from '../lib/crypto.ts';
import { audit } from '../objects.ts';
import * as S from '../schemas.ts';
import { classify, eventBody, loadForClient, recordDelivery, TYPE_SCOPE, typesFor, type Client } from './core.ts';

declare module 'fastify' {
  interface FastifyRequest { client: Client }
}

const TOKEN_SECONDS = 3600;

const Contract = z.object({
  schema_version: z.string(), source_system: z.literal('orca_note'), source_instance_id: S.Id, object_id: S.Id, object_type: z.string(),
  workspace_id: S.Id, notebook_id: S.Id.nullable(), parent_id: S.Id.nullable(), project_ids: z.array(S.Id), linked_note_ids: z.array(S.Id),
  title: z.string(), tags: z.array(z.string()), tag_ids: z.array(S.Id), revision: z.number().int(), content_revision: z.number().int(), content_hash: z.string().nullable(),
  created_at: z.string(), updated_at: z.string(), author_id: S.Id, source_url: z.string(), knowledge_policy: S.Knowledge, ai_processing_policy: S.AiPolicy,
  representation: z.enum(['full', 'metadata_only']), state: S.State, deleted: z.boolean(),
  attachments: z.array(z.object({ id: S.Id, object_type: z.literal('document'), filename: z.string(), mime_type: z.string(), size_bytes: z.number() })),
  document: z.object({ filename: z.string(), mime_type: z.string(), size_bytes: z.number(), sha256: z.string().nullable(), version: z.number().int(), page_count: z.number().int().nullable(),
    text_status: z.string(), text_origin: z.enum(['extracted', 'ocr']).nullable(), text_machine_generated: z.boolean() }).optional(),
  data: z.record(z.string(), z.unknown()).optional(), source: z.object({ url: z.string().nullable(), author: z.string().nullable() }).optional(),
  content_markdown: z.string().nullable().optional(), content_plaintext: z.string().nullable().optional(),
});

const ChangeEvent = z.object({
  event_id: S.Id, sequence: z.number().int(), event_type: z.string(),
  action: z.enum(['upsert', 'remove', 'stale']).describe('upsert = načti objekt; remove = vyřaď ho všude; stale = předaná verze už není aktuální a nová čeká na schválení'),
  reason: z.enum(['deleted', 'trashed', 'access_revoked', 'awaiting_approval']).nullable(), object_id: S.Id, object_type: z.string(), revision: z.number().int(), changed: z.array(z.string()), occurred_at: z.string(),
});

export function integrationApi(app: App): void {
  const throttle = new Throttle(10, 15 * 60_000);
  const tags = ['integrations'];
  const security = [{ integration: [] }];
  const limit = { rateLimit: { max: 600, timeWindow: '1 minute' } };

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));

  app.post('/token', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { tags, security: [], summary: 'OAuth 2.0 Client Credentials', description: 'Token platí hodinu. Údaje klienta jdou poslat v těle nebo v hlavičce Authorization: Basic.', consumes: ['application/x-www-form-urlencoded', 'application/json'],
      body: z.object({ grant_type: z.literal('client_credentials'), client_id: z.string().optional(), client_secret: z.string().optional(), scope: z.string().optional() }),
      response: { 200: z.object({ access_token: z.string(), token_type: z.literal('Bearer'), expires_in: z.number(), scope: z.string() }) } },
  }, async (req) => {
    const basic = /^Basic (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const [bid, bsecret] = basic ? Buffer.from(basic, 'base64').toString().split(':') : [];
    const id = req.body.client_id ?? bid ?? '';
    const secret = req.body.client_secret ?? bsecret ?? '';
    throttle.check(req.ip);
    const c = S.Id.safeParse(id).success ? await db.one(sql`select * from integration_clients where id = ${id}`) : undefined;
    if (!c || !safeEqual(sha256(secret), c.secret_hash)) {
      throttle.fail(req.ip);
      await audit(db, { clientId: c?.id, ip: req.ip }, 'integration.auth_failed');
      throw unauthenticated('Neplatné údaje integračního klienta.');
    }
    if (!c.enabled || c.revoked_at || (c.expires_at && c.expires_at < new Date().toISOString())) throw forbidden('Přístup klienta byl vypnutý nebo vypršel.');
    const scopes = req.body.scope ? req.body.scope.split(' ').filter((s) => c.scopes.includes(s)) : c.scopes;
    const token = newToken('oni_');
    await db.run(sql`delete from integration_tokens where expires_at < now()`);
    await db.run(sql`insert into integration_tokens (token_hash, client_id, scopes, expires_at) values (${hashToken(token)}, ${c.id}, ${scopes}, now() + make_interval(secs => ${TOKEN_SECONDS}))`);
    return { access_token: token, token_type: 'Bearer' as const, expires_in: TOKEN_SECONDS, scope: scopes.join(' ') };
  });

  const need = (...scopes: string[]) => async (req: FastifyRequest) => {
    const token = /^Bearer (oni_\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token) throw unauthenticated('Chybí přístupový token integrace.');
    const c = await db.one(sql`select c.id, t.scopes, c.scopes as granted, c.last_access_at, coalesce((i.settings->>'integrations_enabled')::boolean, false) as on
      from integration_tokens t join integration_clients c on c.id = t.client_id cross join instance i
      where t.token_hash = ${hashToken(token)} and t.expires_at > now() and c.enabled and c.revoked_at is null and (c.expires_at is null or c.expires_at > now())`);
    if (!c) throw unauthenticated('Token integrace neplatí.');
    if (!c.on) throw new ApiError(403, 'integration_disabled', 'Integrace je na serveru vypnutá.');
    // Scopes are intersected with the current ones, so narrowing a client works at once.
    req.client = { id: c.id, scopes: (c.scopes as string[]).filter((s) => c.granted.includes(s)), ip: req.ip };
    for (const s of scopes) if (!req.client.scopes.includes(s)) throw new ApiError(403, 'insufficient_scope', `Klient nemá oprávnění ${s}.`);
    if (!c.last_access_at || Date.parse(c.last_access_at) < Date.now() - 30_000) await db.run(sql`update integration_clients set last_access_at = now(), last_access_ip = ${req.ip} where id = ${c.id}`);
  };

  app.get('/info', {
    config: limit, preHandler: need('integration:read'),
    schema: { tags, security, response: { 200: z.object({ instance_id: S.Id, epoch: z.number().int().describe('Zvýší se po každé obnově serveru ze zálohy'), app_version: z.string(), api_version: z.string(), schema_version: z.string(), features: z.array(z.string()), object_types: z.array(z.string()), sync: z.object({ mechanisms: z.array(z.string()), recommended_interval_seconds: z.number(), journal_retention_days: z.number(), permission_max_age_seconds: z.number().describe('Jak dlouho smí klient používat data bez ověření oprávnění') }), scopes: z.array(z.string()) }) } },
  }, async (req) => {
    const i = (await db.one(sql`select * from instance`))!;
    return {
      instance_id: i.instance_id, epoch: i.epoch, app_version: VERSION, api_version: API_VERSION, schema_version: '1.0', features: ['changes', 'snapshot', 'webhooks', 'tombstones', 'versions', 'document_text', 'document_download'],
      object_types: typesFor(req.client).map((t) => (t === 'file' ? 'document' : t)), scopes: req.client.scopes,
      sync: { mechanisms: ['changes', 'snapshot', 'webhooks'], recommended_interval_seconds: i.settings.integration_interval_seconds ?? 300, journal_retention_days: i.settings.journal_retention_days ?? 90, permission_max_age_seconds: 86_400 },
    };
  });

  const one = async (c: Client, type: string, id: string, content: boolean): Promise<Row> => {
    const [row] = await loadForClient(c, { where: sql`o.id = ${id} and o.object_type = ${type}`, content });
    if (!row) throw notFound(); // same answer for missing and forbidden
    return row;
  };
  const list = async (c: Client, type: string, q: { cursor?: string | undefined; limit: number; notebook_id?: string | undefined; workspace_id?: string | undefined }) => {
    const f: Sql[] = [sql`o.object_type = ${type}`];
    if (q.cursor) {
      const at = unsign<{ i: string }>(q.cursor);
      if (!at?.i) throw invalid('Neplatný ukazatel stránky.');
      f.push(sql`o.id > ${at.i}`);
    }
    if (q.workspace_id) f.push(sql`o.workspace_id = ${q.workspace_id}`);
    if (q.notebook_id) f.push(sql`o.notebook_id = ${q.notebook_id}`);
    const where = f.reduce((a, b) => sql`${a} and ${b}`);
    const items = await loadForClient(c, { where, order: sql`v.id`, limit: q.limit + 1, content: false });
    const more = items.length > q.limit;
    if (more) items.pop();
    await recordDelivery(c, items, 'metadata', type);
    return { items: items as never, next_cursor: more ? sign({ i: items.at(-1)!.object_id }) : null };
  };

  const PLURAL: Record<string, string> = { workspace: 'workspaces', notebook: 'notebooks', note: 'notes', file: 'documents', project: 'projects', task: 'tasks', contact: 'contacts', asset: 'assets', meeting: 'meetings', transcript: 'transcripts', tag: 'tags' };
  for (const [type, plural] of Object.entries(PLURAL)) {
    app.get(`/${plural}`, { config: limit, preHandler: need(TYPE_SCOPE[type]!), schema: { tags, security, summary: 'Seznam bez obsahu', querystring: S.PageQuery.extend({ workspace_id: S.Id.optional(), notebook_id: S.Id.optional() }), response: { 200: S.pageOf(Contract) } } }, (req) => list(req.client, type, req.query));
    app.get(`/${plural}/:id`, { config: limit, preHandler: need(TYPE_SCOPE[type]!), schema: { tags, security, params: S.IdParam, response: { 200: Contract } } }, async (req) => {
      const row = await one(req.client, type, (req.params as Row).id, true);
      await recordDelivery(req.client, [row], row.representation === 'full' ? 'content' : 'metadata', type);
      return row as never;
    });
  }

  const requireFull = (row: Row) => {
    if (row.representation !== 'full') throw new ApiError(403, 'metadata_only', 'U tohoto objektu jsou povolená jen metadata.');
    return row;
  };

  app.get('/notes/:id/content', { config: limit, preHandler: need('notes:read'), schema: { tags, security, params: S.IdParam, querystring: z.object({ format: z.enum(['markdown', 'plaintext', 'html', 'native']).default('markdown') }), response: { 200: z.object({ object_id: S.Id, revision: z.number().int(), content_hash: z.string().nullable(), format: z.string(), content: z.unknown() }) } } }, async (req) => {
    const row = requireFull(await one(req.client, 'note', req.params.id, true));
    let content: unknown = req.query.format === 'plaintext' ? row.content_plaintext : row.content_markdown;
    if (req.query.format === 'native' || req.query.format === 'html') {
      const { toHtml } = await import('../lib/richtext.ts');
      const doc = (await db.one(sql`select content_json from contents where object_id = ${row.object_id}`))!.content_json;
      content = req.query.format === 'native' ? doc : toHtml(doc, { fileUrl: (id) => `orcanote://file/${id}`, noteUrl: (id) => `orcanote://note/${id}` });
    }
    await recordDelivery(req.client, [row], 'content', 'note.content');
    return { object_id: row.object_id, revision: row.revision, content_hash: row.content_hash, format: req.query.format, content };
  });
  app.get('/notes/:id/versions', { config: limit, preHandler: need('notes:read'), schema: { tags, security, summary: 'Seznam verzí bez obsahu; starší znění se nepředává', params: S.IdParam, response: { 200: S.listOf(z.object({ revision: z.number().int(), created_at: z.string(), author_id: S.Id.nullable() })) } } }, async (req) => {
    requireFull(await one(req.client, 'note', req.params.id, false));
    return { items: (await db.query(sql`select revision, created_at, author_id from versions where object_id = ${req.params.id} order by revision desc`)) as { revision: number; created_at: string; author_id: string | null }[] };
  });

  app.get('/documents/:id/metadata', { config: limit, preHandler: need('documents:read'), schema: { tags, security, params: S.IdParam, response: { 200: Contract } } }, async (req) => {
    const row = await one(req.client, 'file', req.params.id, false);
    await recordDelivery(req.client, [row], 'metadata', 'document.metadata');
    return row as never;
  });
  app.get('/documents/:id/text', { config: limit, preHandler: need('documents:read'), schema: { tags, security, params: S.IdParam, response: { 200: z.object({ object_id: S.Id, revision: z.number().int(), text: z.string().nullable(), origin: z.enum(['extracted', 'ocr']).nullable(), machine_generated: z.boolean(), status: z.string() }) } } }, async (req) => {
    const row = requireFull(await one(req.client, 'file', req.params.id, true));
    await recordDelivery(req.client, [row], 'content', 'document.text');
    return { object_id: row.object_id, revision: row.revision, text: row.content_plaintext, origin: row.document.text_origin, machine_generated: row.document.text_machine_generated, status: row.document.text_status };
  });
  app.get('/documents/:id/download', { config: limit, preHandler: need('documents:read', 'documents:download'), schema: { tags, security, summary: 'Originální soubor; povoluje se zvlášť', params: S.IdParam } }, async (req, reply) => {
    const row = requireFull(await one(req.client, 'file', req.params.id, false));
    const grant = await db.one(sql`select 1 from integration_grants where client_id = ${req.client.id} and workspace_id = ${row.workspace_id} and allow_download`);
    if (!grant) throw forbidden('Stahování originálů není v tomto prostoru povolené.');
    const f = (await db.one(sql`select * from files where object_id = ${row.object_id} and current`))!;
    await recordDelivery(req.client, [row], 'original', 'document.download');
    return sendBlob(req, reply, f as never, false);
  });

  const audience = (c: Client) => `client:${c.id}`;
  app.get('/snapshot', {
    config: limit, preHandler: need('changes:read'),
    schema: { tags, security, summary: 'Úplný seznam povolených objektů', description: 'Pro první načtení, kontrolu a stav po chybě 410. Co v celém snímku chybí, má klient vyřadit. `cursor` se použije pro `/changes` až po zpracování všech stránek.', querystring: z.object({ page: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }),
      response: { 200: z.object({ items: z.array(Contract), next_page: z.string().nullable(), cursor: z.string() }) } },
  }, async (req) => {
    const state = req.query.page ? unsign<{ after: string; cursor: string; c: string }>(req.query.page) : { after: '00000000-0000-0000-0000-000000000000', cursor: encodeCursor(audience(req.client), await head()), c: req.client.id };
    if (!state || state.c !== req.client.id) throw invalid('Neplatná stránka.');
    const items = await loadForClient(req.client, { where: sql`o.id > ${state.after}`, order: sql`v.id`, limit: req.query.limit, content: false });
    await recordDelivery(req.client, items, 'metadata', 'snapshot');
    return { items: items as never, next_page: items.length === req.query.limit ? sign({ ...state, after: items.at(-1)!.object_id }) : null, cursor: state.cursor };
  });

  app.get('/changes', {
    config: limit, preHandler: need('changes:read'),
    schema: { tags, security, summary: 'Změny od posledního ukazatele', description: 'Události jsou ve stálém pořadí podle `sequence`. Mezery v číslech jsou v pořádku, patří objektům, které klient nesmí vidět. Ukazatel si ulož až po trvalém uložení změn. Chyba 410 `cursor_expired` znamená načíst `/snapshot`.',
      querystring: z.object({ cursor: z.string(), limit: z.coerce.number().int().min(1).max(500).default(200) }),
      response: { 200: z.object({ changes: z.array(ChangeEvent), next_cursor: z.string(), has_more: z.boolean() }) } },
  }, async (req) => {
    const from = await decodeCursor(audience(req.client), req.query.cursor);
    const { rows, last, more } = await readChanges(from.sequence, req.query.limit, { clientId: req.client.id });
    const list = await classify(req.client.id, typesFor(req.client), rows);
    const gone = list.filter((c) => c.action === 'remove').map((c) => c.row.object_id);
    if (gone.length) await db.run(sql`update integration_deliveries set revoked_at = now() where client_id = ${req.client.id} and object_id = any (${gone})`);
    await db.run(sql`update integration_clients set last_sequence = ${from.sequence} where id = ${req.client.id}`);
    return { changes: list.map(eventBody) as never, next_cursor: encodeCursor(audience(req.client), { epoch: from.epoch, sequence: last }), has_more: more };
  });
}
