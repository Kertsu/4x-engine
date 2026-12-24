import type { MembershipChange, Rally, RallyDeployment, RallyRepository } from "@4x-engine/core";
import { and, asc, eq, gt, inArray, isNull, min, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { baseAttacks, marches, rallies, rallyJoins } from "../schema.js";

type RallyRow = typeof rallies.$inferSelect;

export class PgRallyRepository implements RallyRepository {
    constructor(private readonly db: Executor) {}

    async insert(rally: Omit<Rally, "joins">): Promise<void> {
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

    async findByIds(ids: Array<string>): Promise<Array<Rally>> {
        if (ids.length === 0) {
            return [];
        }
        return this.withJoins(await this.db.select().from(rallies).where(inArray(rallies.id, ids)));
    }

    async outbound(allianceId: string, now: Date): Promise<Array<Rally>> {
        const rows = await this.db
            .select()
            .from(rallies)
            .where(and(eq(rallies.allianceId, allianceId), gt(rallies.arrivesAt, now)))
            .orderBy(asc(rallies.launchAt), asc(rallies.id));
        return this.withJoins(rows);
    }

    async basesReplaying({ allianceId, baseIds, after }: MembershipChange): Promise<Array<string>> {
        const changing = sql`any(${sql.param([...baseIds])}::uuid[])`;
        const time = sql`${after.toISOString()}::timestamptz`;
        // A rally, its attack and its leader's march have one id. A leader's come from its marches,
        // which are indexed by base; a joiner's march has an id of its own.
        const { rows } = await this.db.execute<{ id: string }>(sql`
            with affected as materialized (
                select march_id as id from ${baseAttacks}
                where defender_base_id = ${changing} and rally_id is not null
                    and arrives_at > ${time}
                union
                select id from ${marches}
                where base_id = ${changing} and target_base_id is not null and rally_id = id
                    and arrives_at > ${time}
                union
                select id from ${rallies}
                where alliance_id = ${allianceId}::uuid and arrives_at > ${time}
                    and launch_at > ${time}
                    and (leader_base_id = ${changing} or exists (
                        select from ${rallyJoins}
                        where rally_id = ${rallies}.id and base_id = ${changing}
                    ))
            )
            select attacker_base_id as id from ${baseAttacks} join affected on march_id = affected.id
            union
            select defender_base_id from ${baseAttacks} join affected on march_id = affected.id
            union
            select leader_base_id from ${rallies} join affected using (id)
            union
            select base_id from ${rallyJoins} join affected on rally_id = affected.id
        `);
        return rows.map(({ id }) => id);
    }

    async earliestLaunch(): Promise<Date | null> {
        const [row] = await this.db.select({ earliest: min(rallies.launchAt) }).from(rallies);
        return row.earliest;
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
        for (const { rallyId, deployment, ...join } of joins) {
            const group = joinsByRally.get(rallyId) ?? [];
            group.push({ ...deployment, ...join, loadPercent: deployment.loadPercent ?? 0 });
            joinsByRally.set(rallyId, group);
        }

        return rows.map(({ id, leaderBaseId, leader, startedAt, recalledAt, ...details }) => ({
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
        }));
    }
}

function snapshotOf({ army, origin, modifiers, loadPercent }: RallyDeployment) {
    return { army, origin, modifiers, loadPercent };
}
