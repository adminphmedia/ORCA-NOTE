import { db, sql, type Db, type Row } from './db.ts';
import { ApiError } from './errors.ts';
import { sign, unsign } from './lib/crypto.ts';

/**
 * A cursor is a position in the journal tied to the server epoch. The epoch changes on every restore
 * from backup, because the restored journal may lack changes a reader has already seen.
 */
export interface Position { epoch: number; sequence: number }

export const encodeCursor = (audience: string, p: Position) => sign({ a: audience, e: p.epoch, s: p.sequence });

export async function head(tx: Db = db): Promise<Position> {
  const r = (await tx.one(sql`select epoch, greatest(coalesce((select max(sequence) from changes), 0), coalesce((settings->>'journal_floor')::bigint, 0)) as sequence from instance`))!;
  return { epoch: r.epoch, sequence: r.sequence };
}

export async function decodeCursor(audience: string, cursor: string): Promise<Position> {
  const c = unsign<{ a: string; e: number; s: number }>(cursor);
  if (!c || c.a !== audience) throw new ApiError(400, 'invalid_cursor', 'Neplatný ukazatel synchronizace.');
  const i = (await db.one(sql`select epoch, coalesce((settings->>'journal_floor')::bigint, 0) as floor from instance`))!;
  if (c.e !== i.epoch || c.s < i.floor) {
    throw new ApiError(410, 'cursor_expired', 'Ukazatel už neplatí. Načti znovu celý snímek dat.', { reason: c.e !== i.epoch ? 'server_restored' : 'retention' });
  }
  return { epoch: c.e, sequence: c.s };
}

export async function readChanges(after: number, limit: number, who: { userId: string } | { clientId: string }): Promise<{ rows: Row[]; last: number; more: boolean }> {
  const rows = await db.query(sql`select * from changes where sequence > ${after}
    and (only_user_id is null or only_user_id = ${'userId' in who ? who.userId : null}::uuid)
    and (only_client_id is null or only_client_id = ${'clientId' in who ? who.clientId : null}::uuid)
    order by sequence limit ${limit + 1}`);
  const more = rows.length > limit;
  if (more) rows.pop();
  return { rows, last: rows.at(-1)?.sequence ?? after, more };
}
