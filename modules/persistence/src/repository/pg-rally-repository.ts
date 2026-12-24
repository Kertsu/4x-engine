import type { MembershipChange, Rally, RallyDeployment, RallyRepository } from "@4x-engine/core";
import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { arrivals, baseAttacks, marches, rallies, rallyJoins } from "../schema.js";

type RallyRow = typeof rallies.$inferSelect;

export class PgRallyRepository implements RallyRepository {
    constructor(private readonly db: Executor) {}

    async insert(rally: Omit<Rally, "joins" | "roster">): Promise<void> {
        const { leader, ...details } = rally;
        await this.db.insert(rallies).values({
            ...details,
            leaderBaseId: leader.baseId,
            leader: snapshotOf(leader),
            startedAt: leader.startedAt,
            recalledAt: leader.recalledAt,
        });
    }

    async addJoin(rallyId: string, join: RallyDeployment): Promise<void> {
        await this.db.insert(rallyJoins).values({
            rallyId,
            baseId: join.baseId,
            marchId: join.marchId,
            startedAt: join.startedAt,
            reachesLeaderAt: join.reachesLeaderAt,
            recalledAt: join.recalledAt,
            deployment: snapshotOf(join),
            launched: false,
        });
    }

    async recall(rallyId: string, baseId: string, at: Date): Promise<void> {
        const [leader] = await this.db
            .update(rallies)
            .set({ recalledAt: at })
            .where(
                and(
                    eq(rallies.id, rallyId),
                    eq(rallies.leaderBaseId, baseId),
                    isNull(rallies.recalledAt)
                )
            )
            .returning({ id: rallies.id });
        if (!leader) {
            await this.db
                .update(rallyJoins)
                .set({ recalledAt: at })
                .where(
                    and(
                        eq(rallyJoins.rallyId, rallyId),
                        eq(rallyJoins.baseId, baseId),
                        isNull(rallyJoins.recalledAt)
                    )
                );
        }
    }

    async launch(rallyId: string, roster: ReadonlyArray<string>): Promise<void> {
        await this.db
            .update(rallies)
            .set({ launched: roster.length > 0 })
            .where(eq(rallies.id, rallyId));
        // The leader has no join of its own.
        if (roster.length > 1) {
            await this.db
                .update(rallyJoins)
                .set({ launched: true })
                .where(
                    and(eq(rallyJoins.rallyId, rallyId), inArray(rallyJoins.baseId, [...roster]))
                );
        }
    }

    async findByIds(ids: Array<string>): Promise<Array<Rally>> {
        if (ids.length === 0) {
            return [];
        }
        return this.withJoins(await this.db.select().from(rallies).where(inArray(rallies.id, ids)));
    }

    async findDecided(ids: Array<string>): Promise<Array<Rally>> {
        if (ids.length === 0) {
            return [];
        }
        return this.withJoins(
            await this.db
                .select()
                .from(rallies)
                .where(
                    and(
                        inArray(rallies.id, ids),
                        or(isNotNull(rallies.launched), isNotNull(rallies.recalledAt))
                    )
                )
        );
    }

    async outbound(allianceId: string, now: Date): Promise<Array<Rally>> {
        const rows = await this.db
            .select()
            .from(rallies)
            .where(and(eq(rallies.allianceId, allianceId), gt(rallies.arrivesAt, now)))
            .orderBy(asc(rallies.launchAt), asc(rallies.id));
        return this.withJoins(rows);
    }

    async pruneOnBases(before: Date): Promise<number> {
        const { rows } = await this.db.execute<{ id: string }>(sql`
            select id from ${rallies}
            where arrives_at < ${before.toISOString()}::timestamptz
                and target->>'baseId' is not null
                and not exists (
                    select from ${arrivals} where ${arrivals.id} in (${rallies.id}, launch_id)
                )
                and not exists (
                    select from ${marches} where ${marches.id} = ${rallies.id} and result is null
                )
                and not exists (
                    select from ${rallyJoins} join ${marches} on ${marches.id} = march_id
                    where ${rallyJoins.rallyId} = ${rallies.id} and result is null
                )
        `);
        const ids = rows.map(({ id }) => id);
        if (ids.length === 0) {
            return 0;
        }

        // Left by a server from before landings were on the list, which called such a rally off.
        await this.db.delete(baseAttacks).where(inArray(baseAttacks.rallyId, ids));
        await this.db.delete(rallies).where(inArray(rallies.id, ids));
        return ids.length;
    }

    async basesReplaying({ allianceId, baseIds, after }: MembershipChange): Promise<Array<string>> {
        const changing = sql`any(${sql.param([...baseIds])}::uuid[])`;
        const time = sql`${after.toISOString()}::timestamptz`;
        // A rally, its attack and its leader's march have one id. A leader's come from its marches,
        // which are indexed by base; a joiner's march has an id of its own.
        const { rows } = await this.db.execute<{ id: string }>(sql`
            with landing as materialized (
                select ${rallies}.id, leader_base_id, defender_base_id from ${rallies}
                join ${baseAttacks} on march_id = ${rallies}.id
                where launched and ${rallies}.id in (
                    select march_id from ${baseAttacks}
                    where defender_base_id = ${changing} and rally_id is not null
                        and arrives_at > ${time}
                    union
                    select id from ${marches}
                    where base_id = ${changing} and target_base_id is not null and rally_id = id
                        and arrives_at > ${time}
                )
            )
            select leader_base_id as id from landing
            union
            select defender_base_id from landing
            union
            select base_id from ${rallyJoins} join landing on rally_id = landing.id where launched
            union
            select changed.id from unnest(${sql.param([...baseIds])}::uuid[]) as changed(id)
            where exists (
                select from ${rallies}
                where alliance_id = ${allianceId}::uuid and arrives_at > ${time}
                    and launched is not null and launch_at > ${time}
                    and (leader_base_id = changed.id or exists (
                        select from ${rallyJoins}
                        where rally_id = ${rallies}.id and base_id = changed.id
                    ))
            )
        `);
        return rows.map(({ id }) => id);
    }

    private async withJoins(rows: Array<RallyRow>): Promise<Array<Rally>> {
        if (rows.length === 0) {
            return [];
        }
        const joins = await this.db
            .select()
            .from(rallyJoins)
            .where(
                inArray(
                    rallyJoins.rallyId,
                    rows.map(({ id }) => id)
                )
            )
            .orderBy(asc(rallyJoins.startedAt), asc(rallyJoins.marchId));
        const joinsByRally = new Map<string, Array<RallyDeployment>>();
        const joinersOut = new Map<string, Array<string>>();
        for (const { rallyId, deployment, launched, ...join } of joins) {
            const group = joinsByRally.get(rallyId) ?? [];
            group.push({ ...deployment, ...join, loadPercent: deployment.loadPercent ?? 0 });
            joinsByRally.set(rallyId, group);
            if (launched) {
                joinersOut.set(rallyId, [...(joinersOut.get(rallyId) ?? []), join.baseId]);
            }
        }
        const rosterOf = ({ id, launched, leaderBaseId }: RallyRow) => {
            if (launched === null) {
                return null;
            }
            return launched ? [leaderBaseId, ...(joinersOut.get(id) ?? [])] : [];
        };

        return rows.map((row) => {
            const {
                id,
                leaderBaseId,
                leader,
                startedAt,
                recalledAt,
                launched: _launched,
                ...details
            } = row;
            return {
                ...details,
                id,
                leader: {
                    ...leader,
                    loadPercent: leader.loadPercent ?? 0,
                    baseId: leaderBaseId,
                    marchId: id,
                    startedAt,
                    reachesLeaderAt: startedAt,
                    recalledAt,
                },
                joins: joinsByRally.get(id) ?? [],
                roster: rosterOf(row),
            };
        });
    }
}

function snapshotOf({ army, origin, modifiers, loadPercent }: RallyDeployment) {
    return { army, origin, modifiers, loadPercent };
}
