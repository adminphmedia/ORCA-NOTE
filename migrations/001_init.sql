create extension if not exists unaccent;
create extension if not exists pg_trgm;
create extension if not exists citext;

-- One row. `epoch` grows on every restore from backup, which invalidates old sync cursors.
create table instance (
  one boolean primary key default true check (one),
  instance_id uuid not null default gen_random_uuid(),
  epoch int not null default 1,
  settings jsonb not null default '{}',
  created_at timestamptz(3) not null default now()
);
insert into instance default values;

create table users (
  id uuid primary key default gen_random_uuid(),
  email citext not null unique,
  name text not null,
  role text not null default 'user' check (role in ('admin','user','guest')),
  status text not null default 'active' check (status in ('active','blocked')),
  password_hash text not null,
  totp_secret_enc text,
  totp_enabled_at timestamptz(3),
  totp_last_step bigint not null default 0,
  locale text not null default 'cs',
  timezone text not null default 'Europe/Prague',
  preferences jsonb not null default '{}',
  quota_bytes bigint,
  personal_workspace_id uuid,
  created_at timestamptz(3) not null default now(),
  last_login_at timestamptz(3)
);

create table recovery_codes (
  user_id uuid not null references users on delete cascade,
  code_hash text not null,
  used_at timestamptz(3),
  primary key (user_id, code_hash)
);

-- Invitations, password resets, device pairing codes, login challenges and calendar feeds.
create table one_time_tokens (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('invite','password_reset','pairing','login')),
  token_hash text not null unique,
  user_id uuid references users on delete cascade,
  data jsonb not null default '{}',
  attempts int not null default 0,
  created_at timestamptz(3) not null default now(),
  expires_at timestamptz(3) not null,
  used_at timestamptz(3)
);

create table devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  name text not null,
  platform text not null check (platform in ('ios','android','macos','windows','linux','other')),
  app_version text,
  created_at timestamptz(3) not null default now(),
  last_seen_at timestamptz(3),
  revoked_at timestamptz(3)
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  kind text not null check (kind in ('web','device','token')),
  device_id uuid references devices on delete cascade,
  name text,
  scope text not null default 'full' check (scope in ('full','capture','read','calendar')),
  token_hash text not null unique,
  ip text,
  user_agent text,
  created_at timestamptz(3) not null default now(),
  last_seen_at timestamptz(3) not null default now(),
  mfa_at timestamptz(3) not null default now(),
  expires_at timestamptz(3),
  revoked_at timestamptz(3)
);
create index on sessions (user_id);

-- Every user-visible object shares this header. Rows survive permanent deletion as empty tombstones.
create table objects (
  id uuid primary key,
  object_type text not null check (object_type in ('workspace','notebook_stack','notebook','note','template','file','tag',
    'task','project','contact','asset','meeting','transcript')),
  workspace_id uuid not null references objects deferrable initially deferred,
  notebook_id uuid references objects deferrable initially deferred,
  parent_id uuid references objects deferrable initially deferred,
  ancestor_ids uuid[] not null default '{}',
  owner_id uuid not null references users,
  title text not null default '',
  data jsonb not null default '{}',
  state text not null default 'active' check (state in ('active','archived','trashed','deleted')),
  trashed_with uuid,
  trashed_at timestamptz(3),
  revision bigint not null default 1,
  content_revision bigint not null default 1,
  content_hash text not null default '',
  knowledge_policy text check (knowledge_policy in ('private','manual_approval','automatic','metadata_only')),
  ai_processing_policy text check (ai_processing_policy in ('ai_disabled','local_only','approved_providers','external_allowed')),
  created_at timestamptz(3) not null default now(),
  updated_at timestamptz(3) not null default now(),
  updated_by uuid references users,
  check (object_type <> 'workspace' or (workspace_id = id and knowledge_policy is not null and ai_processing_policy is not null))
);
create index objects_ws on objects (workspace_id, object_type, state, updated_at desc, id);
create index objects_nb on objects (notebook_id, object_type, updated_at desc, id) where notebook_id is not null;
create index objects_anc on objects using gin (ancestor_ids);
create index objects_due on objects ((data->>'due_at')) where object_type = 'task' and state = 'active';
create index objects_import_key on objects (workspace_id, (data->>'import_key')) where data ? 'import_key';
create unique index objects_tag_name on objects (workspace_id, lower(title)) where object_type = 'tag' and state in ('active','archived');
create index objects_barcode on objects ((data->>'barcode')) where object_type = 'asset';

create table workspace_members (
  workspace_id uuid not null references objects on delete cascade,
  user_id uuid not null references users on delete cascade,
  role text not null check (role in ('owner','admin','editor','viewer')),
  created_at timestamptz(3) not null default now(),
  primary key (workspace_id, user_id)
);
create index on workspace_members (user_id);

create table contents (
  object_id uuid primary key references objects on delete cascade,
  content_json jsonb not null,
  markdown text not null,
  plaintext text not null
);

create table versions (
  object_id uuid not null references objects on delete cascade,
  revision bigint not null,
  title text not null,
  content_json jsonb not null,
  author_id uuid references users,
  created_at timestamptz(3) not null default now(),
  primary key (object_id, revision)
);

-- tag / project / attachment / note_link edges
create table links (
  from_id uuid not null references objects on delete cascade,
  to_id uuid not null references objects on delete cascade,
  kind text not null check (kind in ('tag','project','note_link')),
  primary key (from_id, kind, to_id)
);
create index on links (to_id, kind);

create table search_index (
  object_id uuid primary key references objects on delete cascade,
  tsv tsvector not null,
  norm text not null
);
create index on search_index using gin (tsv);

create table blobs (
  sha256 text primary key,
  size bigint not null,
  created_at timestamptz(3) not null default now(),
  unreferenced_since timestamptz(3)
);

create table files (
  object_id uuid not null references objects on delete cascade,
  version int not null,
  current boolean not null default true,
  sha256 text not null references blobs,
  filename text not null,
  mime_type text not null,
  size bigint not null,
  text text,
  text_source text check (text_source in ('extracted','ocr')),
  text_status text not null default 'pending' check (text_status in ('pending','done','none','failed')),
  text_error text,
  page_count int,
  thumb_sha256 text references blobs,
  created_at timestamptz(3) not null default now(),
  created_by uuid references users,
  primary key (object_id, version)
);
create unique index files_current on files (object_id) where current;
create index on files (sha256);

create table uploads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  size bigint not null,
  received bigint not null default 0,
  data jsonb not null,
  created_at timestamptz(3) not null default now()
);

create table shares (
  id uuid primary key default gen_random_uuid(),
  object_id uuid not null references objects on delete cascade,
  kind text not null check (kind in ('user','link')),
  user_id uuid references users on delete cascade,
  role text not null default 'viewer' check (role in ('viewer','editor')),
  token_hash text unique,
  token_enc text,
  password_hash text,
  expires_at timestamptz(3),
  created_by uuid not null references users on delete cascade,
  created_at timestamptz(3) not null default now(),
  last_used_at timestamptz(3),
  use_count int not null default 0,
  check ((kind = 'user') = (user_id is not null)),
  unique (object_id, user_id)
);
create index on shares (user_id);

create table shortcuts (
  user_id uuid not null references users on delete cascade,
  object_id uuid not null references objects on delete cascade,
  position int not null default 0,
  primary key (user_id, object_id)
);

create table saved_searches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  name text not null,
  query text not null,
  created_at timestamptz(3) not null default now()
);

create table reminders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  object_id uuid not null references objects on delete cascade,
  remind_at timestamptz(3) not null,
  message text,
  notified_at timestamptz(3),
  done_at timestamptz(3),
  created_at timestamptz(3) not null default now()
);
create index on reminders (remind_at) where notified_at is null and done_at is null;

create table notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  kind text not null,
  title text not null,
  body text,
  object_id uuid references objects on delete cascade,
  created_at timestamptz(3) not null default now(),
  read_at timestamptz(3)
);
create index on notifications (user_id, created_at desc);

-- Transactional journal. `sequence` is assigned under an advisory lock, so it follows commit order.
create table changes (
  sequence bigint generated always as identity primary key,
  event_id uuid not null default gen_random_uuid(),
  event_type text not null,
  object_id uuid not null references objects,
  object_type text not null,
  workspace_id uuid not null,
  revision bigint not null,
  aspects text[] not null default '{}',
  user_id uuid,
  only_user_id uuid,
  only_client_id uuid,
  occurred_at timestamptz(3) not null default now()
);
create index on changes (object_id, sequence);
create index on changes (occurred_at);

create table sync_ops (
  user_id uuid not null references users on delete cascade,
  op_id uuid not null,
  result jsonb not null,
  created_at timestamptz(3) not null default now(),
  primary key (user_id, op_id)
);

create table audit_events (
  id bigint generated always as identity primary key,
  at timestamptz(3) not null default now(),
  user_id uuid,
  client_id uuid,
  action text not null,
  object_id uuid,
  ip text,
  detail jsonb not null default '{}'
);
create index on audit_events (at desc);
create index on audit_events (client_id, at desc);

create table jobs (
  id bigint generated always as identity primary key,
  kind text not null,
  payload jsonb not null default '{}',
  status text not null default 'queued' check (status in ('queued','running','done','failed')),
  run_at timestamptz(3) not null default now(),
  attempts int not null default 0,
  max_attempts int not null default 5,
  locked_at timestamptz(3),
  error text,
  dedupe_key text,
  created_at timestamptz(3) not null default now(),
  finished_at timestamptz(3)
);
create index on jobs (run_at) where status = 'queued';
create unique index jobs_dedupe on jobs (dedupe_key) where status = 'queued' and dedupe_key is not null;

create table transfers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  direction text not null check (direction in ('import','export')),
  format text not null,
  status text not null default 'queued' check (status in ('queued','running','done','failed')),
  params jsonb not null default '{}',
  result jsonb not null default '{}',
  file_path text,
  error text,
  created_at timestamptz(3) not null default now(),
  finished_at timestamptz(3)
);

-- Read-only integration clients (ORCA MEMORY)
create table integration_clients (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  secret_hash text not null,
  scopes text[] not null,
  enforceable_ai_policies text[] not null default '{}',
  enabled boolean not null default true,
  expires_at timestamptz(3),
  created_by uuid not null references users,
  created_at timestamptz(3) not null default now(),
  last_access_at timestamptz(3),
  last_access_ip text,
  last_sequence bigint,
  revoked_at timestamptz(3)
);

create table integration_tokens (
  token_hash text primary key,
  client_id uuid not null references integration_clients on delete cascade,
  scopes text[] not null,
  expires_at timestamptz(3) not null
);

-- Consent of a workspace's owner/admin for one client. notebook_ids null = all notebooks.
create table integration_grants (
  client_id uuid not null references integration_clients on delete cascade,
  workspace_id uuid not null references objects on delete cascade,
  notebook_ids uuid[],
  object_types text[] not null,
  allow_download boolean not null default false,
  granted_by uuid not null references users,
  created_at timestamptz(3) not null default now(),
  primary key (client_id, workspace_id)
);

create table integration_approvals (
  client_id uuid not null references integration_clients on delete cascade,
  object_id uuid not null references objects on delete cascade,
  content_revision bigint not null,
  status text not null check (status in ('approved','rejected')),
  approved_by uuid not null references users,
  approved_at timestamptz(3) not null default now(),
  primary key (client_id, object_id)
);

-- What each client was really handed; drives tombstones and the "loaded by connector" status.
create table integration_deliveries (
  client_id uuid not null references integration_clients on delete cascade,
  object_id uuid not null references objects on delete cascade,
  revision bigint not null,
  representation text not null,
  first_at timestamptz(3) not null default now(),
  last_at timestamptz(3) not null default now(),
  revoked_at timestamptz(3),
  primary key (client_id, object_id)
);

create table webhooks (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references integration_clients on delete cascade,
  url text not null,
  secret_enc text not null,
  event_types text[] not null default '{}',
  status text not null default 'active' check (status in ('active','suspended','disabled')),
  consecutive_failures int not null default 0,
  dispatched_sequence bigint not null default 0,
  created_at timestamptz(3) not null default now(),
  last_success_at timestamptz(3),
  last_error text
);

create table webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  webhook_id uuid not null references webhooks on delete cascade,
  sequence bigint not null,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending','delivered','failed')),
  attempts int not null default 0,
  next_attempt_at timestamptz(3) not null default now(),
  response_status int,
  error text,
  created_at timestamptz(3) not null default now(),
  delivered_at timestamptz(3),
  unique (webhook_id, sequence)
);
create index on webhook_deliveries (next_attempt_at) where status = 'pending';

create table backup_targets (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  location text not null default '',
  repository text not null,
  kind text not null check (kind in ('rest','sftp','folder')),
  secrets_enc text not null,
  enabled boolean not null default true,
  connection text not null default 'unknown' check (connection in ('ok','unreachable','auth_failed','unknown')),
  last_seen_at timestamptz(3),
  created_at timestamptz(3) not null default now(),
  last_success_at timestamptz(3),
  last_full_at timestamptz(3),
  alerted_at timestamptz(3),
  last_error text,
  repo_size_bytes bigint
);

create table backup_runs (
  id uuid primary key default gen_random_uuid(),
  target_id uuid references backup_targets on delete cascade,
  kind text not null check (kind in ('full','changes','check','restore_test')),
  status text not null default 'running' check (status in ('running','succeeded','failed')),
  started_at timestamptz(3) not null default now(),
  finished_at timestamptz(3),
  detail jsonb not null default '{}',
  error text
);
create index on backup_runs (started_at desc);

-- 1 = read, 2 = edit, 3 = manage, 4 = owner
create function role_level(r text) returns int language sql immutable as
$$ select case r when 'owner' then 4 when 'admin' then 3 when 'editor' then 2 when 'viewer' then 1 else 0 end $$;

create function access_level(o objects, u uuid) returns int language sql stable as $$
  select greatest(
    coalesce((select role_level(m.role) from workspace_members m where m.workspace_id = o.workspace_id and m.user_id = u), 0),
    coalesce((select max(role_level(s.role)) from shares s
      where s.user_id = u and s.object_id = any (array[o.id, o.notebook_id] || o.ancestor_ids)
        and (s.expires_at is null or s.expires_at > now())), 0))
$$;

create function ai_rank(p text) returns int language sql immutable as
$$ select case p when 'ai_disabled' then 0 when 'local_only' then 1 when 'approved_providers' then 2 when 'external_allowed' then 3 end $$;

-- The strictest rule on the path workspace > notebook > parent > object wins.
-- content_level: 0 nothing, 1 metadata only, 2 full content.
create function effective_policy(o objects, out content_level int, out needs_approval boolean, out ai int, out parents_active boolean)
language sql stable as $$
  select min(case x.knowledge_policy when 'private' then 0 when 'metadata_only' then 1 else 2 end),
         coalesce(bool_or(x.knowledge_policy = 'manual_approval'), false),
         min(ai_rank(x.ai_processing_policy)),
         bool_and(x.state in ('active','archived'))
  from objects x
  where x.id = any (array[o.id, o.workspace_id, o.notebook_id] || o.ancestor_ids)
$$;

-- 0 = invisible, 1 = metadata, 2 = full. The single place that decides what an integration client may see.
create function integration_level(o objects, c uuid, ignore_approval boolean default false) returns int language sql stable as $$
  select coalesce((
    select case
      when not p.parents_active or p.content_level = 0 then 0
      when p.needs_approval and not ignore_approval and not exists (select 1 from integration_approvals a
        where a.client_id = c and a.object_id = o.id and a.status = 'approved' and a.content_revision = o.content_revision) then 0
      else p.content_level end
    from integration_clients k
    join integration_grants g on g.client_id = k.id and g.workspace_id = o.workspace_id
    cross join lateral effective_policy(o) p
    where k.id = c and k.enabled and k.revoked_at is null and (k.expires_at is null or k.expires_at > now())
      and coalesce((select (settings->>'integrations_enabled')::boolean from instance), false)
      and o.object_type <> 'template'
      and (o.object_type = any (g.object_types) or o.object_type = 'workspace')
      and (g.notebook_ids is null or o.object_type = 'workspace' or o.id = any (g.notebook_ids) or o.notebook_id = any (g.notebook_ids))
      and (p.ai = 3 or (array['ai_disabled','local_only','approved_providers'])[p.ai + 1] = any (k.enforceable_ai_policies))
  ), 0)
$$;
