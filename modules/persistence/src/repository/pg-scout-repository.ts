import type { Scout, ScoutArrival, ScoutRepository, ScoutResult } from "@4x-engine/core";
import {
    and,
    asc,
    eq,
    exists,
    getTableColumns,
    gt,
    gte,
    isNull,
    lt,
    lte,
    min,
    or,
    sql,
    type SQLWrapper,
} from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { bases, scouts } from "../schema.js";

const { result, ...trip } = getTableColumns(scouts);

export function scoutsInvolving(baseId: string | SQLWrapper) {
    return or(eq(scouts.senderBaseId, baseId), eq(scouts.targetBaseId, baseId));
}

export function scoutAfterCheckpoint(checkpoint: Date | SQLWrapper) {
    return and(isNull(scouts.recalledAt), gt(scouts.arrivesAt, checkpoint));
}

/** Includes every unresolved scout whose snapshot can depend on these bases, or vice versa. */
export async function scoutLockIds(
    db: Executor,
    ids: ReadonlyArray<string>
): Promise<Array<string>> {
    const seeds = sql.join(
        ids.map((id) => sql`(${id}::uuid)`),
        sql`, `
    );
    const { rows } = await db.execute<{ id: string }>(sql`
        with recursive scout_locks(id) as (
            values ${seeds}
            union
            select case when scout_locks.id = ${scouts.senderBaseId}
                then ${scouts.targetBaseId} else ${scouts.senderBaseId} end
            from scout_locks
            join ${scouts} on ${scoutsInvolving(sql`scout_locks.id`)}
            where ${scouts.recalledAt} is null and ${result} is null
        )
        select id from scout_locks
    `);
    return rows.map(({ id }) => id);
}

export async function saveScoutResults(db: Executor, results: ReadonlyMap<string, ScoutResult>) {
    for (const [id, saved] of results) {
        await db
            .update(scouts)
            .set({ result: saved })
            .where(and(eq(scouts.id, id), isNull(result)));
    }
}

export class PgScoutRepository implements ScoutRepository {
    constructor(private readonly db: Executor) {}

    async insert(scout: Scout): Promise<void> {
        await this.db.insert(scouts).values(scout);
    }

    async findById(id: string): Promise<Scout | null> {
        const [scout] = await this.db.select(trip).from(scouts).where(eq(scouts.id, id));
        return scout ?? null;
    }

    async recall({ id, recalledAt, returnsAt }: Scout): Promise<void> {
        await this.db.update(scouts).set({ recalledAt, returnsAt }).where(eq(scouts.id, id));
    }

    outgoing(baseId: string, now: Date): Promise<Array<Scout>> {
        return this.db
            .select(trip)
            .from(scouts)
            .where(
                and(
                    eq(scouts.senderBaseId, baseId),
                    lte(scouts.startedAt, now),
                    gt(scouts.returnsAt, now)
                )
            )
            .orderBy(asc(scouts.startedAt), asc(scouts.id));
    }

    arrivals(baseId: string, after: Date, upTo: Date): Promise<Array<ScoutArrival>> {
        return this.db
            .select({ scout: trip, result })
            .from(scouts)
            .where(
                and(
                    scoutsInvolving(baseId),
                    scoutAfterCheckpoint(after),
                    lte(scouts.arrivesAt, upTo)
                )
            )
            .orderBy(asc(scouts.arrivesAt), asc(scouts.id));
    }

    async result(id: string): Promise<ScoutResult | null> {
        const [row] = await this.db.select({ result }).from(scouts).where(eq(scouts.id, id));
        return row?.result ?? null;
    }

    async earliestUnsettled(): Promise<Date | null> {
        const [row] = await this.db
            .select({ earliest: min(scouts.arrivesAt) })
            .from(scouts)
            .innerJoin(bases, scoutsInvolving(bases.id))
            .where(scoutAfterCheckpoint(bases.resourcesAt));
        return row.earliest;
    }

    async prune(before: Date): Promise<number> {
        const savedArrival = (baseId: typeof scouts.senderBaseId | typeof scouts.targetBaseId) =>
            this.db
                .select({ id: bases.id })
                .from(bases)
                .where(and(eq(bases.id, baseId), gte(bases.resourcesAt, scouts.arrivesAt)));
        const removed = await this.db
            .delete(scouts)
            .where(
                and(
                    lt(scouts.returnsAt, before),
                    or(
                        sql`${scouts.recalledAt} is not null`,
                        and(
                            exists(savedArrival(scouts.senderBaseId)),
                            exists(savedArrival(scouts.targetBaseId))
                        )
                    )
                )
            )
            .returning({ id: scouts.id });
        return removed.length;
    }
}
