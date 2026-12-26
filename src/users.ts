import { sql, type Db, type Row, type Tx } from './db.ts';
import { ApiError, invalid } from './errors.ts';
import { hashPassword } from './lib/crypto.ts';
import { createObject, type Actor } from './objects.ts';

export async function createWorkspace(tx: Tx, actor: Actor, input: { id?: string | undefined; title: string; data?: Row; personal?: boolean; knowledge_policy?: string | null | undefined; ai_processing_policy?: string | null | undefined }): Promise<string> {
  const ws = await createObject(tx, actor, {
    id: input.id, object_type: 'workspace', title: input.title, data: { ...input.data, kind: input.personal ? 'personal' : 'shared' },
    knowledge_policy: input.knowledge_policy ?? 'private', ai_processing_policy: input.ai_processing_policy ?? 'local_only',
  }, { trusted: true });
  await tx.run(sql`insert into workspace_members (workspace_id, user_id, role) values (${ws.id}, ${actor.userId}, 'owner')`);
  await createObject(tx, actor, { object_type: 'notebook', workspace_id: ws.id, title: 'Poznámky', data: { is_default: true } }, { trusted: true });
  return ws.id;
}

export async function createUser(tx: Tx, input: { email: string; name: string; role: string; password: string; quota_bytes?: number | null }): Promise<Row> {
  if (await tx.one(sql`select 1 from users where email = ${input.email}`)) throw new ApiError(409, 'already_exists', 'Účet s tímto e-mailem už existuje.');
  const user = (await tx.one(sql`insert into users (email, name, role, password_hash, quota_bytes)
    values (${input.email}, ${input.name}, ${input.role}, ${await hashPassword(input.password)}, ${input.quota_bytes ?? null}) returning *`))!;
  const workspaceId = await createWorkspace(tx, { userId: user.id, role: user.role }, { title: 'Osobní', personal: true });
  await tx.run(sql`update users set personal_workspace_id = ${workspaceId} where id = ${user.id}`);
  return { ...user, personal_workspace_id: workspaceId };
}

/** Bytes of all file versions the user owns, trash included. */
export const usedBytes = sql`coalesce((select sum(f.size) from files f join objects x on x.id = f.object_id where x.owner_id = u.id), 0)`;

export async function checkQuota(db: Db, userId: string, extra: number): Promise<void> {
  const row = await db.one(sql`select u.quota_bytes, ${usedBytes}::bigint as used from users u where u.id = ${userId}`);
  if (row?.quota_bytes != null && row.used + extra > row.quota_bytes) {
    throw new ApiError(413, 'quota_exceeded', 'Soubor se nevejde do tvého limitu úložiště.', { used_bytes: row.used, quota_bytes: row.quota_bytes });
  }
}

export async function listUsers(db: Db, where = sql`true`): Promise<Row[]> {
  return db.query(sql`select u.id, u.email, u.name as display_name, u.role, u.status, u.totp_enabled_at is not null as two_factor_enabled,
      ${usedBytes}::bigint as storage_used_bytes, u.quota_bytes as storage_quota_bytes, u.last_login_at, u.created_at,
      (select count(*) from objects where owner_id = u.id and object_type = 'note' and state <> 'deleted') as note_count,
      (select count(*) from objects where owner_id = u.id and object_type = 'file' and state <> 'deleted') as file_count
    from users u where ${where} order by u.name`);
}

/** The server must always keep one working administrator. */
export async function guardLastAdmin(tx: Tx, userId: string): Promise<void> {
  await tx.run(sql`select pg_advisory_xact_lock(727003)`);
  const other = await tx.one(sql`select 1 from users where role = 'admin' and status = 'active' and id <> ${userId}`);
  const self = await tx.one(sql`select 1 from users where role = 'admin' and status = 'active' and id = ${userId}`);
  if (self && !other) throw invalid('Poslední správce musí na serveru zůstat. Nejdřív jmenuj jiného správce.');
}
