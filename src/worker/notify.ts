import { config } from '../config.ts';
import { db, sql } from '../db.ts';
import { mail } from '../mail.ts';

export async function notify(userId: string, kind: string, title: string, body: string | null, objectId: string | null = null): Promise<void> {
  await db.run(sql`insert into notifications (user_id, kind, title, body, object_id) values (${userId}, ${kind}, ${title}, ${body}, ${objectId})`);
  const u = await db.one(sql`select email, coalesce((preferences->>'email_notifications')::boolean, true) as wants from users where id = ${userId}`);
  if (u?.wants) await mail(u.email, `ORCA NOTE: ${title}`, `${body ?? ''}\n\n${config.publicUrl}`).catch((err: Error) => console.error('E-mail se nepodařilo odeslat', err.message));
}

export async function notifyAdmins(kind: string, title: string, body: string): Promise<void> {
  for (const a of await db.query(sql`select id from users where role = 'admin' and status = 'active'`)) await notify(a.id, kind, title, body);
}
