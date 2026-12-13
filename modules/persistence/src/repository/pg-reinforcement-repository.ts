import type {
    RecalledReinforcement,
    Reinforcement,
    ReinforcementRepository,
} from "@4x-engine/core";
import { and, eq, exists, gt, gte, inArray, isNull, lt, not, or } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { fromReinforcementRow, toStoredDefences } from "../mapper/reinforcement-mapper.js";
import { colonies, reinforcements } from "../schema.js";

/**
 * The rows a colony's settle needs: its own until it has saved their return, and those it hosts
 * until it has saved past their end (a recall or a wipe-out), since it may still replay landings
 * before that.
 */
export function reinforcementsForColony(
    colonyId: string | typeof colonies.id,
    resourcesAt: Date | typeof colonies.resourcesAt
) {
    return or(
        and(eq(reinforcements.senderColonyId, colonyId), not(reinforcements.returned)),
        and(
            eq(reinforcements.hostColonyId, colonyId),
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

    async participantIds(id: string, involvingColonyId: string): Promise<Array<string>> {
        const { senderColonyId, hostColonyId } = reinforcements;
        const [row] = await this.db
            .select({ senderColonyId, hostColonyId })
            .from(reinforcements)
            .where(
                and(
                    eq(reinforcements.id, id),
                    or(eq(senderColonyId, involvingColonyId), eq(hostColonyId, involvingColonyId))
                )
            );
        return row ? [row.senderColonyId, row.hostColonyId] : [];
    }

    async activeInvolving(colonyIds: Array<string>): Promise<Array<Reinforcement>> {
        if (colonyIds.length === 0) {
            return [];
        }

        const rows = await this.db
            .select()
            .from(reinforcements)
            .where(
                and(
                    isNull(reinforcements.recalledAt),
                    or(
                        inArray(reinforcements.senderColonyId, colonyIds),
                        inArray(reinforcements.hostColonyId, colonyIds)
                    )
                )
            );
        return rows.map(fromReinforcementRow);
    }

    async recall({ id, recall }: RecalledReinforcement): Promise<void> {
        await this.db
            .update(reinforcements)
            .set({ recalledAt: recall.at, returnsAt: recall.returnsAt })
            .where(and(eq(reinforcements.id, id), isNull(reinforcements.recalledAt)));
    }

    /** Rows home before `before` whose sender saved the return and whose host saved past it. */
    async prune(before: Date): Promise<number> {
        const hostSaved = this.db
            .select({ id: colonies.id })
            .from(colonies)
            .where(
                and(
                    eq(colonies.id, reinforcements.hostColonyId),
                    gte(colonies.resourcesAt, reinforcements.recalledAt)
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
