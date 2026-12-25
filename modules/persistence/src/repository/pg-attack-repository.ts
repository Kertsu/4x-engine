import type { AttackRepository, IncomingAttack, TakenAttack } from "@4x-engine/core";
import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

export class PgAttackRepository implements AttackRepository {
    constructor(private readonly db: Executor) {}

    async add(defenderBaseId: string, attack: IncomingAttack): Promise<void> {
        await this.db.insert(schema.baseAttacks).values({
            marchId: attack.marchId,
            defenderBaseId,
            attackerBaseId: attack.attackerBaseId,
            arrivesAt: attack.arrivesAt,
            scheduled: true,
            ...("rallyId" in attack
                ? { rallyId: attack.rallyId }
                : {
                      army: attack.army,
                      modifiers: attack.modifiers,
                      loadPercent: attack.loadPercent,
                  }),
        });
    }

    async take(marchId: string): Promise<TakenAttack | null> {
        const { baseAttacks: attacks } = schema;
        const [taken] = await this.db
            .delete(attacks)
            .where(eq(attacks.marchId, marchId))
            .returning({
                attackerBaseId: attacks.attackerBaseId,
                targetBaseId: attacks.defenderBaseId,
                result: attacks.result,
            });

        return taken ?? null;
    }

    async targetIds(attackerBaseId: string, marchId: string): Promise<Array<string>> {
        const { baseId, id, rallyId, result, targetBaseId } = schema.marches;
        // By the base, which is indexed, and the id as text: a client may send any string.
        const rows = await this.db
            .select({ targetBaseId })
            .from(schema.marches)
            .where(
                and(
                    eq(baseId, attackerBaseId),
                    eq(sql`${id}::text`, marchId),
                    isNull(rallyId),
                    isNull(result)
                )
            );

        return rows.flatMap((row) => row.targetBaseId ?? []);
    }

    async defendingAllyIds(marchId: string): Promise<Array<string>> {
        const { baseAttacks: attacks, reinforcements } = schema;
        const rows = await this.db
            .select({ id: reinforcements.senderBaseId })
            .from(attacks)
            .innerJoin(reinforcements, eq(reinforcements.hostBaseId, attacks.defenderBaseId))
            .where(
                and(
                    eq(attacks.marchId, marchId),
                    reinforcements.arrived,
                    lte(reinforcements.arrivesAt, attacks.arrivesAt),
                    or(
                        isNull(reinforcements.recalledAt),
                        gt(reinforcements.recalledAt, attacks.arrivesAt)
                    )
                )
            );

        return rows.map(({ id }) => id);
    }
}
