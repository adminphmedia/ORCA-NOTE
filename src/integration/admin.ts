import { z } from 'zod';
import type { App } from '../app.ts';
import { db, json, sql, transaction, type Row, type Tx } from '../db.ts';
import { forbidden, invalid, notFound } from '../errors.ts';
import { encrypt, newToken, sha256 } from '../lib/crypto.ts';
import { audit, canRead, journal, loadObjects, lockObject, MANAGE, publicType, type Actor } from '../objects.ts';
import * as S from '../schemas.ts';
import { internalType, SCOPES, TYPE_SCOPE } from './core.ts';
import { checkWebhookUrl } from './webhooks.ts';

const Scope = z.enum(SCOPES as [string, ...string[]]);
const PublicType = z.enum(Object.keys(TYPE_SCOPE).filter((t) => t !== 'workspace').map(publicType) as [string, ...string[]]);
const DEFAULT_SCOPES = SCOPES.filter((s) => s !== 'documents:download');

/** Makes the client look again at every object whose visibility may have changed. */
export async function refreshClient(tx: Tx, actor: Actor, clientId: string, workspaceId?: string): Promise<void> {
  const rows = await tx.query(sql`select o.id, o.object_type, o.workspace_id, o.revision from objects o where o.state <> 'deleted' and (${workspaceId ?? null}::uuid is null or o.workspace_id = ${workspaceId ?? null})
    and (o.workspace_id in (select workspace_id from integration_grants where client_id = ${clientId}) or o.id in (select object_id from integration_deliveries where client_id = ${clientId} and revoked_at is null))`);
  journal(tx, actor.userId, ...rows.map((r) => ({ event: 'access.permission_changed', objectId: r.id, objectType: r.object_type, workspaceId: r.workspace_id, revision: r.revision, aspects: ['access' as const], onlyClientId: clientId })));
}

export function integrationAdminRoutes(app: App): void {
  const tags = ['orca-memory'];
  const admin = { auth: 'admin' as const };
  const step = { auth: 'admin' as const, stepUp: true };

  const Grant = z.object({ workspace_id: S.Id, workspace_title: z.string(), notebook_ids: z.array(S.Id).nullable().describe('null = všechny zápisníky'), object_types: z.array(z.string()), allow_original_files: z.boolean(), granted_by: S.Id, created_at: z.string() });
  const Client = z.object({
    id: S.Id, name: z.string(), enabled: z.boolean(), scopes: z.array(z.string()), enforceable_ai_policies: z.array(S.AiPolicy), expires_at: z.string().nullable(), created_at: z.string(), revoked_at: z.string().nullable(),
    last_access_at: z.string().nullable(), last_access_ip: z.string().nullable(), delivered_count: z.number().int(), pending_changes: z.number().int().nullable().describe('Kolik záznamů žurnálu klient ještě nečetl'),
    workspace_ids: z.array(S.Id), notebook_ids: z.array(S.Id), object_types: z.array(z.string()), allow_original_files: z.boolean(),
  });
  const clients = async (where = sql`true`) => (await db.query(sql`select c.*, (select count(*) from integration_deliveries d where d.client_id = c.id and d.revoked_at is null) as delivered_count,
      case when c.last_sequence is not null then (select count(*) from changes where sequence > c.last_sequence) end as pending_changes,
      coalesce((select jsonb_agg(g.workspace_id) from integration_grants g where g.client_id = c.id), '[]') as workspace_ids,
      coalesce((select jsonb_agg(distinct n) from integration_grants g, unnest(g.notebook_ids) n where g.client_id = c.id), '[]') as notebook_ids,
      coalesce((select jsonb_agg(distinct case t when 'file' then 'document' else t end) from integration_grants g, unnest(g.object_types) t where g.client_id = c.id), '[]') as object_types,
      coalesce((select bool_or(allow_download) from integration_grants g where g.client_id = c.id), false) as allow_original_files
    from integration_clients c where ${where} order by c.created_at`)) as z.infer<typeof Client>[];

  const Settings = z.object({ enabled: z.boolean(), interval_seconds: z.number().int() });
  const settings = async () => { const s = (await db.one(sql`select settings from instance`))!.settings; return { enabled: s.integrations_enabled ?? false, interval_seconds: s.integration_interval_seconds ?? 300 }; };
  app.get('/integration/settings', { schema: { tags, response: { 200: Settings } } }, settings);
  app.put('/integration/settings', { config: step, schema: { tags, summary: 'Hlavní vypínač integrace; zapnutím se nic samo nezpřístupní', body: z.object({ enabled: z.boolean().optional(), interval_seconds: z.number().int().min(60).max(86_400).optional() }), response: { 200: Settings } } }, async (req) => {
    const patch: Row = {};
    if (req.body.enabled !== undefined) patch.integrations_enabled = req.body.enabled;
    if (req.body.interval_seconds) patch.integration_interval_seconds = req.body.interval_seconds;
    await db.run(sql`update instance set settings = settings || ${json(patch)}::jsonb`);
    await audit(db, req.actor, 'integration.settings', null, patch);
    return settings();
  });

  app.get('/integration/clients', { schema: { tags, summary: 'Klienti; běžný uživatel vidí jen jejich názvy kvůli souhlasu', response: { 200: S.listOf(Client.partial().required({ id: true, name: true, enabled: true })) } } }, async (req) => {
    const items = await clients();
    return { items: req.actor.role === 'admin' ? items : items.filter((c) => c.enabled && !c.revoked_at).map((c) => ({ id: c.id, name: c.name, enabled: c.enabled, enforceable_ai_policies: c.enforceable_ai_policies })) };
  });
  const Secret = z.object({ client: Client, client_secret: z.string().describe('Zobrazí se jen jednou') });
  app.post('/integration/clients', { config: step, schema: { tags, body: z.object({ name: z.string().min(1).max(100), scopes: z.array(Scope).default(DEFAULT_SCOPES), enforceable_ai_policies: z.array(S.AiPolicy).default([]).describe('Které AI politiky umí druhá strana prokazatelně vynutit. Objekty s ostatními politikami nedostane.'), expires_at: S.IsoDate.nullable().optional() }), response: { 201: Secret } } }, async (req, reply) => {
    const secret = newToken('ons_');
    const b = req.body;
    const row = (await db.one(sql`insert into integration_clients (name, secret_hash, scopes, enforceable_ai_policies, expires_at, created_by) values (${b.name}, ${sha256(secret)}, ${b.scopes}, ${b.enforceable_ai_policies}, ${b.expires_at ?? null}, ${req.actor.userId}) returning id`))!;
    await audit(db, req.actor, 'integration.client_created', null, { client_id: row.id, name: b.name });
    reply.code(201);
    return { client: (await clients(sql`c.id = ${row.id}`))[0]!, client_secret: secret };
  });
  const requireClient = async (tx: Tx, id: string) => {
    const c = await tx.one(sql`select * from integration_clients where id = ${id} and revoked_at is null for update`);
    if (!c) throw notFound('Klient neexistuje.');
    return c;
  };
  app.patch('/integration/clients/:id', { config: step, schema: { tags, params: S.IdParam, body: z.object({ name: z.string().min(1).max(100).optional(), enabled: z.boolean().optional(), scopes: z.array(Scope).optional(), enforceable_ai_policies: z.array(S.AiPolicy).optional(), expires_at: S.IsoDate.nullable().optional() }), response: { 200: Client } } }, async (req) => {
    const b = req.body;
    await transaction(async (tx) => {
      const c = await requireClient(tx, req.params.id);
      await tx.run(sql`update integration_clients set name = ${b.name ?? c.name}, enabled = ${b.enabled ?? c.enabled}, scopes = ${b.scopes ?? c.scopes}, enforceable_ai_policies = ${b.enforceable_ai_policies ?? c.enforceable_ai_policies},
        expires_at = ${b.expires_at !== undefined ? b.expires_at : c.expires_at} where id = ${c.id}`);
      if (b.enforceable_ai_policies || b.scopes) await refreshClient(tx, req.actor, c.id);
      await audit(tx, req.actor, 'integration.client_updated', null, { client_id: c.id, ...b });
    });
    return (await clients(sql`c.id = ${req.params.id}`))[0]!;
  });
  app.post('/integration/clients/:id/rotate-secret', { config: step, schema: { tags, summary: 'Nový přístupový klíč; starý i vydané tokeny hned přestanou platit', params: S.IdParam, response: { 200: Secret } } }, async (req) => {
    const secret = newToken('ons_');
    await transaction(async (tx) => {
      await requireClient(tx, req.params.id);
      await tx.run(sql`update integration_clients set secret_hash = ${sha256(secret)} where id = ${req.params.id}`);
      await tx.run(sql`delete from integration_tokens where client_id = ${req.params.id}`);
      await audit(tx, req.actor, 'integration.secret_rotated', null, { client_id: req.params.id });
    });
    return { client: (await clients(sql`c.id = ${req.params.id}`))[0]!, client_secret: secret };
  });
  app.delete('/integration/clients/:id', { config: step, schema: { tags, summary: 'Odebere přístup natrvalo; historie zůstane', params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    await transaction(async (tx) => {
      await requireClient(tx, req.params.id);
      await tx.run(sql`update integration_clients set revoked_at = now(), enabled = false where id = ${req.params.id}`);
      await tx.run(sql`update integration_deliveries set revoked_at = now() where client_id = ${req.params.id} and revoked_at is null`);
      await tx.run(sql`delete from integration_tokens where client_id = ${req.params.id}`);
      await tx.run(sql`update webhooks set status = 'disabled' where client_id = ${req.params.id}`);
      await audit(tx, req.actor, 'integration.client_revoked', null, { client_id: req.params.id });
    });
    return S.ok;
  });

  // ------------------------------------------------------------- consent per workspace
  app.get('/integration/clients/:id/grants', { schema: { tags, params: S.IdParam, response: { 200: S.listOf(Grant) } } }, async (req) => ({
    items: (await db.query(sql`select g.*, o.title as workspace_title, g.allow_download as allow_original_files, array(select case t when 'file' then 'document' else t end from unnest(g.object_types) t) as object_types
      from integration_grants g join objects o on o.id = g.workspace_id where g.client_id = ${req.params.id} and access_level(o, ${req.actor.userId}) >= ${MANAGE}`)) as z.infer<typeof Grant>[],
  }));
  const GrantParams = z.object({ id: S.Id, workspace_id: S.Id });
  app.put('/integration/clients/:id/grants/:workspace_id', { config: { stepUp: true }, schema: { tags, summary: 'Souhlas s předáváním z jednoho prostoru', description: 'Dává ho vlastník nebo správce prostoru, správce serveru za cizí prostor souhlasit nemůže. Co se opravdu předá, dál určují pravidla prostoru, zápisníku a objektu.', params: GrantParams, body: z.object({ notebook_ids: z.array(S.Id).nullable().default(null), object_types: z.array(PublicType).min(1).default(['notebook', 'note', 'document', 'tag']), allow_original_files: z.boolean().default(false) }), response: { 200: S.Ok } } }, async (req) => {
    const { id, workspace_id } = req.params;
    const b = req.body;
    await transaction(async (tx) => {
      await lockObject(tx, req.actor, workspace_id, MANAGE, 'workspace');
      await requireClient(tx, id);
      if (b.notebook_ids) {
        const found = await tx.query(sql`select id from objects where id = any (${b.notebook_ids}) and object_type = 'notebook' and workspace_id = ${workspace_id}`);
        if (found.length !== new Set(b.notebook_ids).size) throw invalid('Některý zápisník do tohoto prostoru nepatří.');
      }
      await tx.run(sql`insert into integration_grants (client_id, workspace_id, notebook_ids, object_types, allow_download, granted_by) values (${id}, ${workspace_id}, ${b.notebook_ids}, ${b.object_types.map(internalType)}, ${b.allow_original_files}, ${req.actor.userId})
        on conflict (client_id, workspace_id) do update set notebook_ids = excluded.notebook_ids, object_types = excluded.object_types, allow_download = excluded.allow_download, granted_by = excluded.granted_by, created_at = now()`);
      await refreshClient(tx, req.actor, id, workspace_id);
      await audit(tx, req.actor, 'integration.grant_set', workspace_id, { client_id: id, ...b });
    });
    return S.ok;
  });
  app.delete('/integration/clients/:id/grants/:workspace_id', { schema: { tags, params: GrantParams, response: { 200: S.Ok } } }, async (req) => {
    const { id, workspace_id } = req.params;
    await transaction(async (tx) => {
      await lockObject(tx, req.actor, workspace_id, MANAGE, 'workspace');
      if (!(await tx.run(sql`delete from integration_grants where client_id = ${id} and workspace_id = ${workspace_id}`))) throw notFound();
      await refreshClient(tx, req.actor, id, workspace_id);
      await audit(tx, req.actor, 'integration.grant_removed', workspace_id, { client_id: id });
    });
    return S.ok;
  });

  // ------------------------------------------------------------- approvals
  const waiting = (actor: Actor) => sql`o.object_type in ('note','file') and o.state = 'active' and access_level(o, ${actor.userId}) >= ${MANAGE}
    and exists (select 1 from integration_clients k where k.enabled and k.revoked_at is null and integration_level(o, k.id, true) > 0 and integration_level(o, k.id) = 0
      and not exists (select 1 from integration_approvals a where a.client_id = k.id and a.object_id = o.id and a.content_revision = o.content_revision))`;
  app.get('/integration/approvals', { schema: { tags, summary: 'Poznámky a soubory, které čekají na schválení k předání', querystring: z.object({ limit: z.coerce.number().int().min(1).max(200).default(100) }), response: { 200: S.listOf(S.AnyObject) } } }, async (req) => ({
    items: (await loadObjects(db, req.actor, { where: waiting(req.actor), order: sql`o.updated_at desc`, limit: req.query.limit })) as never,
  }));
  app.post('/integration/approvals', { schema: { tags, summary: 'Schválí nebo odmítne předání; platí jen pro uvedenou verzi obsahu', body: z.object({ items: z.array(z.object({ object_id: S.Id, content_revision: z.number().int() })).min(1).max(200), decision: z.enum(['approved', 'rejected']), client_id: S.Id.optional().describe('Bez hodnoty platí pro všechny klienty') }), response: { 200: z.object({ decided: z.number().int(), outdated: z.array(S.Id) }) } } }, async (req) =>
    transaction(async (tx) => {
      const outdated: string[] = [];
      for (const item of req.body.items) {
        const o = await lockObject(tx, req.actor, item.object_id, MANAGE, ['note', 'file']);
        if (o.content_revision !== item.content_revision) { outdated.push(o.id); continue; }
        const targets = await tx.query(sql`insert into integration_approvals (client_id, object_id, content_revision, status, approved_by)
          select k.id, ${o.id}, ${o.content_revision}, ${req.body.decision}, ${req.actor.userId} from integration_clients k join integration_grants g on g.client_id = k.id and g.workspace_id = ${o.workspace_id}
          where k.revoked_at is null and (${req.body.client_id ?? null}::uuid is null or k.id = ${req.body.client_id ?? null})
          on conflict (client_id, object_id) do update set content_revision = excluded.content_revision, status = excluded.status, approved_by = excluded.approved_by, approved_at = now() returning client_id`);
        journal(tx, req.actor.userId, ...targets.map((t) => ({ event: 'knowledge.policy_changed', objectId: o.id, objectType: o.object_type, workspaceId: o.workspace_id, revision: o.revision, aspects: ['policy' as const], onlyClientId: t.client_id })));
        await audit(tx, req.actor, `integration.${req.body.decision}`, o.id, { content_revision: o.content_revision });
      }
      return { decided: req.body.items.length - outdated.length, outdated };
    }));

  // ------------------------------------------------------------- history
  const Delivery = z.object({ object_id: S.Id, object_type: z.string(), title: z.string().nullable().describe('Jen pokud k objektu máš přístup'), revision: z.number().int(), representation: z.string(), first_at: z.string(), last_at: z.string(), revoked_at: z.string().nullable() });
  app.get('/integration/clients/:id/deliveries', { schema: { tags, summary: 'Co si klient opravdu načetl', params: S.IdParam, querystring: z.object({ limit: z.coerce.number().int().min(1).max(500).default(100), offset: z.coerce.number().int().min(0).default(0) }), response: { 200: S.listOf(Delivery) } } }, async (req) => ({
    items: (await db.query(sql`select d.object_id, case o.object_type when 'file' then 'document' else o.object_type end as object_type, case when ${canRead(req.actor)} and o.state <> 'deleted' then o.title end as title, d.revision, d.representation, d.first_at, d.last_at, d.revoked_at
      from integration_deliveries d join objects o on o.id = d.object_id where d.client_id = ${req.params.id} and (${req.actor.role === 'admin'} or ${canRead(req.actor)}) order by d.last_at desc limit ${req.query.limit} offset ${req.query.offset}`)) as z.infer<typeof Delivery>[],
  }));

  // ------------------------------------------------------------- webhooks
  const Webhook = z.object({ id: S.Id, client_id: S.Id, url: z.string(), event_types: z.array(z.string()), status: z.enum(['active', 'suspended', 'disabled']), consecutive_failures: z.number().int(), last_success_at: z.string().nullable(), last_error: z.string().nullable(), created_at: z.string() });
  app.get('/integration/clients/:id/webhooks', { config: admin, schema: { tags, params: S.IdParam, response: { 200: S.listOf(Webhook) } } }, async (req) => ({ items: (await db.query(sql`select * from webhooks where client_id = ${req.params.id} order by created_at`)) as z.infer<typeof Webhook>[] }));
  app.post('/integration/clients/:id/webhooks', { config: step, schema: { tags, params: S.IdParam, body: z.object({ url: z.url().max(2000), event_types: z.array(z.string().max(60)).max(50).default([]).describe('Prázdné = všechny události') }), response: { 201: Webhook.extend({ secret: z.string().describe('Klíč pro ověření podpisu, zobrazí se jen jednou') }) } } }, async (req, reply) => {
    checkWebhookUrl(req.body.url);
    const secret = newToken('whsec_');
    const row = await transaction(async (tx) => {
      await requireClient(tx, req.params.id);
      await audit(tx, req.actor, 'integration.webhook_created', null, { client_id: req.params.id, host: new URL(req.body.url).host });
      return tx.one(sql`insert into webhooks (client_id, url, secret_enc, event_types, dispatched_sequence) values (${req.params.id}, ${req.body.url}, ${encrypt(secret)}, ${req.body.event_types}, (select coalesce(max(sequence), 0) from changes)) returning *`);
    });
    reply.code(201);
    return { ...(row as z.infer<typeof Webhook>), secret };
  });
  app.patch('/integration/webhooks/:id', { config: step, schema: { tags, params: S.IdParam, body: z.object({ status: z.enum(['active', 'disabled']) }), response: { 200: S.Ok } } }, async (req) => {
    const client = await db.one(sql`select c.revoked_at from webhooks w join integration_clients c on c.id = w.client_id where w.id = ${req.params.id}`);
    if (!client) throw notFound();
    if (client.revoked_at) throw forbidden('Klient už nemá přístup.');
    await db.run(sql`update webhooks set status = ${req.body.status}, consecutive_failures = 0, dispatched_sequence = (select coalesce(max(sequence), 0) from changes) where id = ${req.params.id}`);
    return S.ok;
  });
  app.delete('/integration/webhooks/:id', { config: step, schema: { tags, params: S.IdParam, response: { 200: S.Ok } } }, async (req) => {
    if (!(await db.run(sql`delete from webhooks where id = ${req.params.id}`))) throw notFound();
    return S.ok;
  });
  const WebhookDelivery = z.object({ id: S.Id, sequence: z.number().int(), status: z.string(), attempts: z.number().int(), response_status: z.number().int().nullable(), error: z.string().nullable(), created_at: z.string(), delivered_at: z.string().nullable() });
  app.get('/integration/webhooks/:id/deliveries', { config: admin, schema: { tags, params: S.IdParam, response: { 200: S.listOf(WebhookDelivery) } } }, async (req) => ({ items: (await db.query(sql`select * from webhook_deliveries where webhook_id = ${req.params.id} order by created_at desc limit 200`)) as z.infer<typeof WebhookDelivery>[] }));
}
