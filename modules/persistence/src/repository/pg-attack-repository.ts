import type { AttackRepository, AttackResult, IncomingAttack } from "@4x-engine/core";
import { and, eq, inArray, isNotNull, isNull, lt, min, notExists } from "drizzle-orm";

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
            ...("rallyId" in attack
                ? { rallyId: attack.rallyId }
                : {
                      army: attack.army,
                      modifiers: attack.modifiers,
                      loadPercent: attack.loadPercent,
                  }),
        });
    }

    async remove(marchId: string): Promise<void> {
        await this.db.delete(schema.colonyAttacks).where(eq(schema.colonyAttacks.marchId, marchId));
    }

    async prune(before: Date): Promise<number> {
        const { colonyAttacks: attacks, marches, rallyJoins, rallies } = schema;
        const attackerMarchWithoutResult = this.db
            .select({ id: marches.id })
            .from(marches)
            .where(and(eq(marches.id, attacks.marchId), isNull(marches.result)));
        const joinWithoutResult = this.db
            .select({ id: marches.id })
            .from(rallyJoins)
            .innerJoin(marches, eq(marches.id, rallyJoins.marchId))
            .where(and(eq(rallyJoins.rallyId, attacks.rallyId), isNull(marches.result)));

        const removed = await this.db
            .delete(attacks)
            .where(
                and(
                    isNotNull(attacks.result),
                    lt(attacks.arrivesAt, before),
                    notExists(attackerMarchWithoutResult),
                    notExists(joinWithoutResult)
                )
            )
            .returning({ rallyId: attacks.rallyId });

        const rallyIds = removed.flatMap(({ rallyId }) => rallyId ?? []);
        if (rallyIds.length > 0) {
            await this.db.delete(rallies).where(inArray(rallies.id, rallyIds));
        }

        return removed.length;
    }

    async result(attackId: string): Promise<AttackResult | null> {
        const [row] = await this.db
            .select({ result: schema.colonyAttacks.result })
            .from(schema.colonyAttacks)
            .where(eq(schema.colonyAttacks.marchId, attackId));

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
