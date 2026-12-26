import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { join } from 'node:path';
import { config } from './config.ts';
import { db, json, pool, sql, transaction, type Row } from './db.ts';
import { hashToken, newToken, sshKey } from './lib/crypto.ts';
import { audit, type Actor } from './objects.ts';
import { restoreBlobs, restoreConfig, restoreDatabase, snapshots, type Target } from './worker/backup.ts';

/** For the owner with access to the machine: a way back in when the only administrator lost the phone or password. */
async function resetLogin(email: string): Promise<void> {
  const token = newToken();
  const found = await transaction(async (tx) => {
    const u = await tx.one(sql`update users set totp_secret_enc = null, totp_enabled_at = null where lower(email) = lower(${email}) returning id`);
    if (!u) return false;
    await tx.run(sql`delete from recovery_codes where user_id = ${u.id}`);
    await tx.run(sql`update sessions set revoked_at = now() where user_id = ${u.id} and kind = 'web' and revoked_at is null`);
    await tx.run(sql`insert into one_time_tokens (kind, token_hash, user_id, data, expires_at) values ('password_reset', ${hashToken(token)}, ${u.id}, ${json({})}::jsonb, now() + interval '1 hour')`);
    await audit(tx, {}, 'user.login_reset_from_console', null, { user_id: u.id });
    return true;
  });
  if (!found) throw new Error('Uživatel s tímto e-mailem neexistuje.');
  console.log(`Nové heslo se nastaví tady, odkaz platí hodinu:\n${config.publicUrl}/obnova-hesla?token=${token}\nDruhý faktor si uživatel nastaví znovu při přihlášení.`);
}

/** Run after an update: goes through the main functions with the real data and leaves nothing behind. */
export async function selfTest(): Promise<void> {
  process.env.ORCA_SELF_TEST = '1';
  const user = await db.one(sql`select id, role from users where status = 'active' order by role = 'admin' desc, created_at limit 1`);
  if (!user) return; // a fresh server before its first setup
  const { buildApp } = await import('./app.ts');
  const { createObject, getObject, setState, updateObject } = await import('./objects.ts');
  const actor = { userId: user.id as string, role: user.role } as Actor;
  const token = newToken();
  await db.run(sql`insert into sessions (user_id, kind, name, scope, token_hash, expires_at, mfa_at) values (${user.id}, 'device', 'Zkouška po aktualizaci', 'full', ${hashToken(token)}, now() + interval '5 minutes', now())`);
  const app = await buildApp({ logger: false });
  try {
    const get = async (url: string) => {
      const r = await app.inject({ url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` } });
      if (r.statusCode !== 200) throw new Error(`${url.split('?')[0]} odpovídá chybou ${r.statusCode}`);
      return r.json() as Row;
    };
    for (const url of ['/me', '/system/info', '/workspaces', '/notebooks', '/notes?limit=5', '/files?limit=5', '/tasks', '/tags', '/trash', '/search?q=a', '/shortcuts', '/reminders', '/notifications', '/sync/snapshot?limit=5']) await get(url);
    if (user.role === 'admin') for (const url of ['/admin/status', '/admin/users', '/admin/audit', '/admin/backups', '/admin/backups/runs', '/integration/settings', '/integration/clients', '/integration/approvals']) await get(url);
    const [note] = (await get('/notes?limit=1')).items as Row[];
    if (note) { await get(`/notes/${note.id}`); await get(`/notes/${note.id}/versions`); }
    const undo = new Error('undo');
    await transaction(async (tx) => {
      const n = await createObject(tx, actor, { object_type: 'note', title: 'Zkouška', content_json: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'zkouška' }] }] } });
      await updateObject(tx, actor, n.id, { title: 'Zkouška 2', base_revision: 1 });
      if ((await getObject(tx, actor, n.id)).title !== 'Zkouška 2') throw new Error('Uložená poznámka se nenačetla.');
      await setState(tx, actor, n.id, 'trashed');
      tx.beforeCommit(async () => { throw undo; }); // the journal has been written by now, the rest never happens
    }).catch((err: Error) => { if (err !== undo) throw err; });
  } finally {
    await db.run(sql`delete from sessions where token_hash = ${hashToken(token)}`);
    await app.close();
  }
  console.log('Zkouška po aktualizaci prošla.');
}

/** Rebuilds everything from a NAS into /restore. The running server is not touched. */
async function restore(out: string): Promise<void> {
  const env = (name: string) => process.env[name] ?? '';
  const target: Target = { id: 'restore', kind: env('RESTORE_KIND') as Target['kind'], repository: env('RESTORE_REPOSITORY'), secrets: { username: env('RESTORE_USERNAME'), password: env('RESTORE_PASSWORD') } };
  if (target.kind === 'sftp') {
    const key = sshKey();
    const m = /^sftp:([^@]+)@([^:]+)(?::(\d+))?:(\/.*)$/.exec(target.repository);
    if (!m) throw new Error('Adresa má mít tvar uzivatel@server:/slozka, případně uzivatel@server:port:/slozka.');
    target.repository = `sftp:${m[1]}@${m[2]}:${m[4]}`;
    target.secrets = { private_key: key.private_key, port: Number(m[3] ?? 22) };
    console.log(`Vlož tento klíč na Synology do souboru ~/.ssh/authorized_keys uživatele ${m[1]}:\n\n${key.public_key}\n`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    await rl.question('Až to bude, stiskni Enter. ');
    rl.close();
  }
  const until = env('RESTORE_UNTIL') ? new Date(env('RESTORE_UNTIL')) : undefined;
  if (until && Number.isNaN(until.getTime())) throw new Error('Neplatný čas, použij tvar 2026-12-24T18:00.');
  const all = await snapshots(target);
  if (!all.length) throw new Error('Na tomto cíli není žádná záloha.');
  // The first snapshot taken after the wanted moment already holds the whole journal up to it.
  const snap = until ? all.find((s) => Date.parse(s.time) >= until.getTime()) ?? all.at(-1)! : all.at(-1)!;
  console.log(`Používám zálohu z ${new Date(snap.time).toLocaleString('cs-CZ')} (celkem je jich ${all.length}). Obnovuji nastavení…`);
  await restoreConfig(target, snap, join(out, 'config'));
  console.log('Obnovuji databázi…');
  const work = join(out, 'work');
  await mkdir(work, { recursive: true });
  const pgdata = join(out, 'db', '18', 'docker');
  const exact = until && Date.parse(snap.time) >= until.getTime() ? until.toISOString() : undefined;
  const pgx = await restoreDatabase(target, snap, pgdata, work, exact).catch(async (err: Error) => {
    // Nothing was written after the wanted moment, so the end of the journal is that moment.
    if (!exact || !/before configured recovery target/.test(err.message)) throw err;
    await rm(pgdata, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true });
    return restoreDatabase(target, snap, pgdata, work);
  });
  let summary: Record<string, string | number>;
  try {
    // A new epoch tells every synchronizing client that its position in the journal is no longer valid.
    await pgx.client.query('update instance set epoch = epoch + 1');
    await pgx.client.query("update jobs set status = 'queued' where status = 'running'");
    summary = (await pgx.client.query(`select (select count(*)::int from users) as users, (select count(*)::int from objects where object_type = 'note' and state <> 'deleted') as notes,
      (select count(*)::int from objects where object_type = 'file' and state <> 'deleted') as files, (select max(occurred_at) from changes) as last`)).rows[0];
  } finally { await pgx.stop(); }
  // The restored cluster starts with the settings of the compose file.
  await cp(join(work, 'hba.conf'), join(pgdata, 'pg_hba.conf'));
  console.log('Obnovuji soubory…');
  await restoreBlobs(target, snap, join(out, 'blobs'));
  await writeFile(join(out, 'souhrn.txt'), `Obnoveno ze zálohy ${new Date(snap.time).toLocaleString('cs-CZ')}:\n  uživatelé: ${summary.users}\n  poznámky:  ${summary.notes}\n  soubory:   ${summary.files}\n  poslední změna: ${summary.last ? new Date(summary.last).toLocaleString('cs-CZ') : 'žádná'}\n`);
}

const [command, arg] = process.argv.slice(2);
try {
  if (command === 'reset-login' && arg) await resetLogin(arg);
  else if (command === 'self-test') await selfTest();
  else if (command === 'restore') await restore(arg ?? '/restore');
  else throw new Error('Příkazy: restore [složka], reset-login <e-mail>');
} catch (err) {
  console.error(`Chyba: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
