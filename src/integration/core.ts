import { config } from '../config.ts';
import { db, empty, json, sql, type Db, type Row, type Sql } from '../db.ts';
import { AI, policyName, publicType } from '../objects.ts';

export const SCHEMA_VERSION = '1.0';

/** Types visible to integrations and the scope each one needs. */
export const TYPE_SCOPE: Record<string, string> = {
  workspace: 'workspaces:read', notebook: 'notebooks:read', note: 'notes:read', file: 'documents:read', project: 'projects:read', task: 'tasks:read',
  contact: 'contacts:read', asset: 'assets:read', meeting: 'meetings:read', transcript: 'transcripts:read', tag: 'tags:read',
};
export const SCOPES = ['integration:read', ...new Set(Object.values(TYPE_SCOPE)), 'documents:download', 'changes:read'];
export const internalType = (t: string) => (t === 'document' ? 'file' : t);

export interface Client { id: string; scopes: string[]; ip: string }

export const typesFor = (c: Client) => Object.keys(TYPE_SCOPE).filter((t) => c.scopes.includes(TYPE_SCOPE[t]!));

export interface ContractOptions { where?: Sql; order?: Sql; limit?: number; content: boolean }

/** Loads objects as the integration client may see them. Everything goes through integration_level(). */
export async function loadForClient(c: Client, opts: ContractOptions, on: Db = db): Promise<Row[]> {
  const rows = await on.query(sql`
    select v.*, p.*, i.instance_id,
      (select coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title) order by t.title), '[]') from links l join objects t on t.id = l.to_id where l.from_id = v.id and l.kind = 'tag') as tags,
      array(select l.to_id from links l where l.from_id = v.id and l.kind = 'project') as project_ids,
      array(select l.to_id from links l where l.from_id = v.id and l.kind = 'note_link') as linked_note_ids,
      ${opts.content ? sql`c.markdown, c.plaintext, f.text as f_text,` : empty}
      f.version as f_version, f.sha256, f.filename, f.mime_type, f.size, f.text_source, f.text_status, f.page_count,
      case when v.object_type in ('note','meeting','project','contact','asset') then (select jsonb_agg(jsonb_build_object('id', x.id, 'filename', xf.filename, 'mime_type', xf.mime_type, 'size_bytes', xf.size) order by x.created_at)
        from objects x join files xf on xf.object_id = x.id and xf.current where x.parent_id = v.id and x.object_type = 'file' and integration_level(x, ${c.id}) > 0) end as attachments
    from (
      select o.*, integration_level(o, ${c.id}) as level from objects o
      where o.object_type = any (${typesFor(c)}) and o.state in ('active','archived')
        and o.workspace_id in (select workspace_id from integration_grants where client_id = ${c.id})
        ${opts.where ? sql`and ${opts.where}` : empty}
    ) v
    cross join instance i
    cross join lateral effective_policy((select o2 from objects o2 where o2.id = v.id)) p
    left join contents c on c.object_id = v.id
    left join files f on f.object_id = v.id and f.current
    where v.level > 0
    ${opts.order ? sql`order by ${opts.order}` : empty} ${opts.limit ? sql`limit ${opts.limit}` : empty}`);
  return rows.map((r) => contract(r, opts.content));
}

const PATHS: Record<string, string> = { note: 'poznamky', file: 'soubory', notebook: 'zapisniky', workspace: 'prostory', project: 'projekty', contact: 'kontakty', asset: 'zarizeni', meeting: 'schuzky' };

function contract(r: Row, withContent: boolean): Row {
  const full = r.level === 2;
  const type = publicType(r.object_type);
  const out: Row = {
    schema_version: SCHEMA_VERSION, source_system: 'orca_note', source_instance_id: r.instance_id,
    object_id: r.id, object_type: type, workspace_id: r.workspace_id, notebook_id: r.notebook_id, parent_id: r.parent_id,
    project_ids: r.project_ids, linked_note_ids: full ? r.linked_note_ids : [], title: r.title, tags: r.tags.map((t: Row) => t.title), tag_ids: r.tags.map((t: Row) => t.id),
    revision: r.revision, content_revision: r.content_revision,
    // The hash would let a reader test guesses about content it may not see.
    content_hash: full ? r.content_hash : null,
    created_at: r.created_at, updated_at: r.updated_at, author_id: r.owner_id,
    source_url: `${config.publicUrl}/${PATHS[r.object_type] ?? 'polozka'}/${r.id}`,
    knowledge_policy: policyName(r.content_level, r.needs_approval), ai_processing_policy: AI[r.ai as number],
    representation: full ? 'full' : 'metadata_only', state: r.state, deleted: false,
    attachments: (r.attachments ?? []).map((a: Row) => ({ ...a, object_type: 'document' })),
  };
  if (r.object_type === 'file') {
    out.document = {
      filename: r.filename, mime_type: r.mime_type, size_bytes: r.size, sha256: full ? r.sha256 : null, version: r.f_version, page_count: r.page_count,
      text_status: r.text_status, text_origin: r.text_source, text_machine_generated: r.text_source === 'ocr',
    };
  }
  if (!full) return out;
  if (!['note', 'file', 'workspace', 'notebook'].includes(r.object_type)) {
    const { text, ...data } = r.data;
    out.data = data;
    if (r.object_type === 'transcript') {
      out.data.machine_generated = data.machine_generated ?? true;
      if (withContent) out.content_plaintext = text;
    }
  }
  if (r.object_type === 'note') {
    out.source = { url: r.data.source_url ?? null, author: r.data.author ?? null };
    if (withContent) Object.assign(out, { content_markdown: r.markdown, content_plaintext: r.plaintext });
  }
  if (r.object_type === 'file' && withContent) out.content_plaintext = r.f_text;
  return out;
}

export async function recordDelivery(c: Client, items: Row[], representation: 'metadata' | 'content' | 'original', what: string): Promise<void> {
  if (items.length) {
    await db.run(sql`insert into integration_deliveries (client_id, object_id, revision, representation)
      select ${c.id}, id, revision, ${representation} from jsonb_to_recordset(${json(items.map((i) => ({ id: i.object_id, revision: i.revision })))}::jsonb) as x(id uuid, revision bigint)
      on conflict (client_id, object_id) do update set last_at = now(), revoked_at = null,
        revision = case when excluded.representation <> 'metadata' or integration_deliveries.representation = 'metadata' then excluded.revision else integration_deliveries.revision end,
        representation = case when excluded.representation = 'metadata' then integration_deliveries.representation else excluded.representation end`);
  }
  await db.run(sql`insert into audit_events (client_id, action, object_id, ip, detail) values (${c.id}, 'integration.read', ${items.length === 1 ? items[0]!.object_id : null}, ${c.ip}, ${json({ what, representation, count: items.length })}::jsonb)`);
}

export interface ClassifiedChange { action: 'upsert' | 'remove' | 'stale'; reason: string | null; row: Row }

/**
 * Decides what one client learns about journal rows. Objects it never received and may not see
 * are left out completely, so even their existence stays hidden.
 */
export async function classify(clientId: string, types: string[], rows: Row[]): Promise<ClassifiedChange[]> {
  if (!rows.length) return [];
  const ids = [...new Set(rows.map((r) => r.object_id))];
  const state = new Map((await db.query(sql`select o.id, o.state, integration_level(o, ${clientId}) as level, integration_level(o, ${clientId}, true) as level_if_approved,
      d.object_id is not null as delivered, a.status as decision
    from objects o left join integration_deliveries d on d.object_id = o.id and d.client_id = ${clientId}
    left join integration_approvals a on a.object_id = o.id and a.client_id = ${clientId} and a.content_revision = o.content_revision
    where o.id = any (${ids})`)).map((r) => [r.id, r]));
  const out: ClassifiedChange[] = [];
  for (const row of rows) {
    const s = state.get(row.object_id);
    if (!s || !types.includes(row.object_type)) continue;
    if (s.level > 0 && s.state !== 'trashed' && s.state !== 'deleted') out.push({ action: 'upsert', reason: null, row });
    else if (!s.delivered) continue;
    else if (s.level_if_approved > 0 && !s.decision) out.push({ action: 'stale', reason: 'awaiting_approval', row });
    else out.push({ action: 'remove', reason: s.state === 'deleted' ? 'deleted' : s.state === 'trashed' ? 'trashed' : 'access_revoked', row });
  }
  return out;
}

export const eventBody = (c: ClassifiedChange): Row => ({
  event_id: c.row.event_id, sequence: c.row.sequence,
  event_type: c.action === 'remove' && c.reason === 'access_revoked' ? 'access.revoked' : c.row.event_type,
  action: c.action, reason: c.reason, object_id: c.row.object_id, object_type: publicType(c.row.object_type), revision: c.row.revision, changed: c.action === 'upsert' ? c.row.aspects : [], occurred_at: c.row.occurred_at,
});
