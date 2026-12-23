import type { Rally, RallyDeployment, RallyRepository } from "@4x-engine/core";
import { and, asc, desc, eq, gt, inArray, isNull, lte, min } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { rallies, rallyJoins } from "../schema.js";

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
            .where(
                and(
                    eq(rallies.allianceId, allianceId),
                    lte(rallies.startedAt, now),
                    gt(rallies.arrivesAt, now)
                )
            )
            .orderBy(asc(rallies.launchAt), asc(rallies.id));
        return this.withJoins(rows);
    }

    async earliestLaunch(): Promise<Date | null> {
        const [row] = await this.db.select({ earliest: min(rallies.launchAt) }).from(rallies);
        return row.earliest;
    }

    async latestStarted(allianceId: string): Promise<{ startedAt: Date; id: string } | null> {
        const [row] = await this.db
            .select({ startedAt: rallies.startedAt, id: rallies.id })
            .from(rallies)
            .where(eq(rallies.allianceId, allianceId))
            .orderBy(desc(rallies.startedAt), desc(rallies.id))
            .limit(1);
        return row ?? null;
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
