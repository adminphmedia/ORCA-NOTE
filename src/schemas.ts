import { z } from 'zod';
import { AI, KNOWLEDGE, SORTS } from './objects.ts';

export const Id = z.uuid();
export const IsoDate = z.iso.datetime({ offset: true });
export const Email = z.email().max(254).transform((s) => s.toLowerCase());
export const Password = z.string().min(12, 'Heslo musí mít alespoň 12 znaků.').max(256);
export const Ok = z.object({ ok: z.literal(true) });
export const ok = { ok: true } as const;
export const IdParam = z.object({ id: Id });

export const Knowledge = z.enum(KNOWLEDGE);
export const AiPolicy = z.enum(AI);
export const State = z.enum(['active', 'archived', 'trashed', 'deleted']);
export const Role = z.enum(['admin', 'user', 'guest']);
export const WorkspaceRole = z.enum(['owner', 'admin', 'editor', 'viewer']);
export const MemoryState = z.enum(['integration_off', 'private', 'blocked', 'awaiting_approval', 'allowed', 'fetched', 'update_pending', 'revoked'])
  .describe('Jen to, co server opravdu ví. Stavy awaiting_index a indexed přibudou, až je bude ORCA MEMORY umět potvrdit.');

export const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string(), details: z.record(z.string(), z.unknown()).optional() }) });

export const pageOf = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), next_cursor: z.string().nullable() });
export const listOf = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });

export const PageQuery = z.object({
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const Bool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const Header = z.object({
  id: Id,
  object_type: z.string(),
  workspace_id: Id,
  notebook_id: Id.nullable(),
  parent_id: Id.nullable(),
  owner_id: Id,
  title: z.string(),
  state: State,
  trashed_at: z.string().nullable(),
  revision: z.number().int(),
  content_revision: z.number().int(),
  content_hash: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  updated_by: Id.nullable(),
  tag_ids: z.array(Id),
  project_ids: z.array(Id),
  access: z.enum(['read', 'edit', 'manage']),
  knowledge_policy: Knowledge.nullable().describe('null = zděděno'),
  ai_processing_policy: AiPolicy.nullable().describe('null = zděděno'),
  effective_knowledge_policy: Knowledge,
  effective_requires_approval: z.boolean(),
  effective_ai_processing_policy: AiPolicy,
});

const text = (max = 500) => z.string().max(max);
const opt = <T extends z.ZodType>(t: T) => t.nullable().optional();
const day = z.union([z.iso.date(), IsoDate]);

export const RepeatRule = z.string().regex(/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;INTERVAL=[1-9]\d{0,2})?$/)
  .describe('Podmnožina iCalendar RRULE, například FREQ=WEEKLY;INTERVAL=2');

/** Editable fields of each structured type, on top of the common header. */
export const DATA = {
  workspace: z.object({ description: opt(text(5000)), icon: opt(text(50)), color: opt(text(50)), default_knowledge_policy: opt(Knowledge) }),
  notebook_stack: z.object({ color: opt(text(50)), icon: opt(text(50)) }),
  notebook: z.object({ description: opt(text(5000)), icon: opt(text(50)), color: opt(text(50)) }),
  note: z.object({ pinned: z.boolean().optional(), icon: opt(text(50)), color: opt(text(50)), source_url: opt(z.url({ protocol: /^https?$/ }).max(4000)), author: opt(text()),
    location: opt(z.object({ latitude: z.number(), longitude: z.number(), name: opt(text()) })) }),
  template: z.object({ description: opt(text(5000)), icon: opt(text(50)) }),
  tag: z.object({ color: opt(text(50)) }),
  task: z.object({ description: opt(text(20000)), done: z.boolean().optional(), due_at: opt(IsoDate), priority: z.enum(['low', 'normal', 'high']).optional(), flagged: z.boolean().optional(),
    repeat_rule: opt(RepeatRule), assignee_id: opt(Id), position: opt(z.number()) }),
  project: z.object({ description: opt(text(20000)), status: z.enum(['planned', 'active', 'paused', 'done']).optional(), color: opt(text(50)), starts_at: opt(day), ends_at: opt(day) }),
  contact: z.object({ first_name: opt(text()), last_name: opt(text()), company: opt(text()), job_title: opt(text()), emails: z.array(text(254)).max(20).optional(), phones: z.array(text(50)).max(20).optional(),
    address: opt(text(1000)), website: opt(text(1000)), description: opt(text(20000)) }),
  asset: z.object({ category: opt(text()), manufacturer: opt(text()), model: opt(text()), serial_number: opt(text()), barcode: opt(text()), location: opt(text()), purchased_at: opt(day), warranty_until: opt(day),
    price: opt(text(100)), description: opt(text(20000)), service_log: z.array(z.object({ at: day, text: text(5000) })).max(1000).optional() }),
  meeting: z.object({ starts_at: opt(IsoDate), ends_at: opt(IsoDate), location: opt(text()), attendees: z.array(text()).max(500).optional(), description: opt(text(20000)) }),
  transcript: z.object({ text: z.string().max(2_000_000), language: opt(text(20)), machine_generated: z.boolean().optional() }),
} as const;

export const FileFields = z.object({
  filename: z.string(), mime_type: z.string(), size_bytes: z.number(), sha256: z.string(), version: z.number().int(), page_count: z.number().int().nullable(),
  note_ids: z.array(Id), processing: z.enum(['none', 'queued', 'done', 'failed']), processing_error: z.string().nullable(),
  derived_text_kind: z.enum(['extracted', 'ocr']).nullable().describe('extracted = text z dokumentu, ocr = strojově rozpoznaný text'),
  has_thumbnail: z.boolean(), memory_state: MemoryState.optional(),
});

export const Doc = z.record(z.string(), z.unknown()).describe('Dokument TipTap (JSON)');
const NoteExtra = z.object({ todo_count: z.number().optional(), open_todo_count: z.number().optional(), word_count: z.number().optional(), file_ids: z.array(Id), thumbnail_file_id: Id.nullable() });

export const NoteItem = Header.extend(DATA.note.shape).extend(NoteExtra.shape).extend({ object_type: z.literal('note'), preview: z.string(), memory_state: MemoryState.optional() });
export const Note = Header.extend(DATA.note.shape).extend(NoteExtra.shape).extend({ object_type: z.literal('note'), content_json: Doc, markdown: z.string(), plaintext: z.string(), memory_state: MemoryState.optional() });
export const TemplateItem = Header.extend(DATA.template.shape).extend({ object_type: z.literal('template'), preview: z.string() });
export const Template = Header.extend(DATA.template.shape).extend({ object_type: z.literal('template'), content_json: Doc });
export const FileItem = Header.extend(FileFields.shape).extend({ object_type: z.literal('file') });
export const FileDetail = FileItem.extend({ text: z.string().nullable() });
export const Workspace = Header.extend(DATA.workspace.shape).extend({ object_type: z.literal('workspace'), kind: z.enum(['personal', 'shared']), my_role: WorkspaceRole });
export const Notebook = Header.extend(DATA.notebook.shape).extend({ object_type: z.literal('notebook'), is_default: z.boolean().optional(), note_count: z.number().int().optional() });
/** Any object; used where several types are mixed. */
export const AnyObject = z.looseObject(Header.shape);

export const PolicyPatch = z.object({ knowledge_policy: Knowledge.nullable().optional(), ai_processing_policy: AiPolicy.nullable().optional() });
export const CommonCreate = z.object({ id: Id.optional().describe('Klient může poslat vlastní UUID, opakovaný požadavek pak nic nezdvojí.'), title: z.string().max(1000).default(''), tag_ids: z.array(Id).max(200).optional(), project_ids: z.array(Id).max(200).optional() }).extend(PolicyPatch.shape);
export const CommonPatch = z.object({ base_revision: z.number().int().optional(), title: z.string().max(1000).optional(), tag_ids: z.array(Id).max(200).optional(), project_ids: z.array(Id).max(200).optional() }).extend(PolicyPatch.shape);

export const ListQuery = PageQuery.extend({
  workspace_id: Id.optional(),
  parent_id: Id.optional(),
  tag_id: Id.optional(),
  project_id: Id.optional(),
  state: z.enum(['active', 'archived', 'trashed']).default('active'),
  sort: z.enum(SORTS).optional(),
  direction: z.enum(['asc', 'desc']).optional(),
});

export const User = z.object({
  id: Id, email: z.string(), display_name: z.string(), role: Role, status: z.enum(['active', 'blocked']), two_factor_enabled: z.boolean(),
  storage_used_bytes: z.number(), storage_quota_bytes: z.number().nullable(), last_login_at: z.string().nullable(), created_at: z.string(),
  note_count: z.number().int(), file_count: z.number().int(),
});
export const PublicUser = z.object({ id: Id, email: z.string(), display_name: z.string() });

// Named components keep the OpenAPI file readable and give generated clients proper type names.
for (const [id, schema] of Object.entries({ ErrorBody, NoteItem, Note, TemplateItem, Template, FileItem, FileDetail, Workspace, Notebook, AnyObject, User, PublicUser })) z.globalRegistry.add(schema, { id });
