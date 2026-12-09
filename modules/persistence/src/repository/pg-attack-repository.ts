import type { AttackRepository, IncomingAttack, MarchResult } from "@4x-engine/core";
import { and, eq, isNotNull, isNull, lt, min, notExists } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

export class PgAttackRepository implements AttackRepository {
    constructor(private readonly db: Executor) {}

    async add(defenderColonyId: string, attack: IncomingAttack): Promise<void> {
        await this.db.insert(schema.colonyAttacks).values({
            marchId: attack.marchId,
            defenderColonyId,
            attackerColonyId: attack.attackerColonyId,
            arrivesAt: attack.arrivesAt,
            army: attack.army,
            modifiers: attack.modifiers,
            loadPercent: attack.loadPercent,
        });
    }

    async remove(marchId: string): Promise<void> {
        await this.db.delete(schema.colonyAttacks).where(eq(schema.colonyAttacks.marchId, marchId));
    }

    async prune(before: Date): Promise<number> {
        const attacks = schema.colonyAttacks;
        const attackerMarchWithoutResult = this.db
            .select({ id: schema.marches.id })
            .from(schema.marches)
            .where(and(eq(schema.marches.id, attacks.marchId), isNull(schema.marches.result)));

        const removed = await this.db
            .delete(attacks)
            .where(
                and(
                    isNotNull(attacks.result),
                    lt(attacks.arrivesAt, before),
                    notExists(attackerMarchWithoutResult)
                )
            )
            .returning({ marchId: attacks.marchId });

        return removed.length;
    }

    async result(marchId: string): Promise<MarchResult | null> {
        const [row] = await this.db
            .select({ result: schema.colonyAttacks.result })
            .from(schema.colonyAttacks)
            .where(eq(schema.colonyAttacks.marchId, marchId));

        return row?.result ?? null;
    }

    async earliestPending(): Promise<Date | null> {
        const attacks = schema.colonyAttacks;
        const [row] = await this.db
            .select({ earliest: min(attacks.arrivesAt) })
            .from(attacks)
            .where(isNull(attacks.result));

        return row?.earliest ?? null;
    }
}
