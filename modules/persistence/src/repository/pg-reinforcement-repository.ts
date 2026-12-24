import type {
    HostFights,
    RecalledReinforcement,
    Reinforcement,
    ReinforcementRepository,
} from "@4x-engine/core";
import { and, eq, exists, gt, gte, inArray, isNull, lt, not, or, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import {
    fromReinforcementRow,
    fromStoredDefences,
    toStoredDefences,
} from "../mapper/reinforcement-mapper.js";
import { arrivalBases, baseAttacks, bases, reinforcements } from "../schema.js";

/**
 * The rows a base's settle needs: its own until it has saved their return, and those it hosts
 * until it has saved past their end (a recall or a wipe-out), since it may still replay landings
 * before that.
 */
export function reinforcementsForBase(
    baseId: string | typeof bases.id,
    resourcesAt: Date | typeof bases.resourcesAt
) {
    return or(
        and(eq(reinforcements.senderBaseId, baseId), not(reinforcements.returned)),
        and(
            eq(reinforcements.hostBaseId, baseId),
            or(isNull(reinforcements.recalledAt), gt(reinforcements.recalledAt, resourcesAt))
        )
    );
}

export class PgReinforcementRepository implements ReinforcementRepository {
    constructor(private readonly db: Executor) {}

    async insert({ recall, defences, ...row }: Reinforcement): Promise<void> {
        await this.db.insert(reinforcements).values({
            ...row,
            recalledAt: recall?.at,
            returnsAt: recall?.returnsAt,
            defences: toStoredDefences(defences),
        });
    }

    async findById(id: string): Promise<Reinforcement | null> {
        const [row] = await this.db.select().from(reinforcements).where(eq(reinforcements.id, id));
        return row ? fromReinforcementRow(row) : null;
    }

    async participantIds(id: string, involvingBaseId: string): Promise<Array<string>> {
        const { senderBaseId, hostBaseId } = reinforcements;
        const [row] = await this.db
            .select({ senderBaseId, hostBaseId })
            .from(reinforcements)
            .where(
                and(
                    eq(reinforcements.id, id),
                    or(eq(senderBaseId, involvingBaseId), eq(hostBaseId, involvingBaseId))
                )
            );
        return row ? [row.senderBaseId, row.hostBaseId] : [];
    }

    async activeInvolving(baseIds: Array<string>): Promise<Array<Reinforcement>> {
        if (baseIds.length === 0) {
            return [];
        }

        const rows = await this.db
            .select()
            .from(reinforcements)
            .where(
                and(
                    isNull(reinforcements.recalledAt),
                    or(
                        inArray(reinforcements.senderBaseId, baseIds),
                        inArray(reinforcements.hostBaseId, baseIds)
                    )
                )
            );
        return rows.map(fromReinforcementRow);
    }

    async fightsOf(ids: Array<string>): Promise<ReadonlyMap<string, HostFights>> {
        // One statement, so that both come from one moment.
        const rows = await this.db
            .select({
                id: reinforcements.id,
                defences: reinforcements.defences,
                unsavedAt: sql<Array<string>>`array(
                    select to_json(${baseAttacks.arrivesAt}) #>> '{}' from ${baseAttacks}
                    where ${baseAttacks.defenderBaseId} = ${reinforcements.hostBaseId}
                    and ${baseAttacks.rallyId} is not null and ${baseAttacks.result} is null
                )`,
            })
            .from(reinforcements)
            .where(inArray(reinforcements.id, ids));
        return new Map(
            rows.map(({ id, defences, unsavedAt }) => [
                id,
                {
                    defences: fromStoredDefences(defences),
                    unsavedAt: unsavedAt.map((at) => new Date(at)),
                },
            ])
        );
    }

    async hostsOf(senderBaseIds: ReadonlyArray<string>): Promise<Array<string>> {
        const earlierAtHost = this.db
            .select({ id: arrivalBases.arrivalId })
            .from(arrivalBases)
            .where(
                and(
                    eq(arrivalBases.baseId, reinforcements.hostBaseId),
                    lt(arrivalBases.dueAt, reinforcements.recalledAt)
                )
            );
        const rows = await this.db
            .select({ id: reinforcements.hostBaseId })
            .from(reinforcements)
            .where(
                and(
                    inArray(reinforcements.senderBaseId, [...senderBaseIds]),
                    reinforcements.arrived,
                    not(reinforcements.returned),
                    or(isNull(reinforcements.recalledAt), exists(earlierAtHost))
                )
            );
        return [...new Set(rows.map(({ id }) => id))];
    }

    async arrive(id: string): Promise<void> {
        await this.db
            .update(reinforcements)
            .set({ arrived: true })
            .where(eq(reinforcements.id, id));
    }

    async recall({ id, arrived, recall }: RecalledReinforcement): Promise<void> {
        await this.db
            .update(reinforcements)
            .set({ arrived, recalledAt: recall.at, returnsAt: recall.returnsAt })
            .where(and(eq(reinforcements.id, id), isNull(reinforcements.recalledAt)));
    }

    /** Rows home before `before` whose sender saved the return and whose host saved past it. */
    async prune(before: Date): Promise<number> {
        const hostSaved = this.db
            .select({ id: bases.id })
            .from(bases)
            .where(
                and(
                    eq(bases.id, reinforcements.hostBaseId),
                    gte(bases.resourcesAt, reinforcements.recalledAt)
                )
            );
        const removed = await this.db
            .delete(reinforcements)
            .where(
                and(
                    reinforcements.returned,
                    lt(reinforcements.returnsAt, before),
                    exists(hostSaved)
                )
            )
            .returning({ id: reinforcements.id });
        return removed.length;
    }
}
