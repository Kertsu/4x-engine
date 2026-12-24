import type { AttackRepository, AttackResult, IncomingAttack, TakenAttack } from "@4x-engine/core";
import {
    and,
    eq,
    gt,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    min,
    notExists,
    or,
    sql,
} from "drizzle-orm";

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
            ...("rallyId" in attack
                ? { rallyId: attack.rallyId }
                : {
                      scheduled: true,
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
            .where(and(eq(attacks.marchId, marchId), isNull(attacks.rallyId)))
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

    async prune(before: Date): Promise<number> {
        const { baseAttacks: attacks, marches, rallyJoins, rallies } = schema;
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
            .select({ result: schema.baseAttacks.result })
            .from(schema.baseAttacks)
            .where(eq(schema.baseAttacks.marchId, attackId));

        return row?.result ?? null;
    }

    async earliestPending(): Promise<Date | null> {
        const attacks = schema.baseAttacks;
        const [row] = await this.db
            .select({ earliest: min(attacks.arrivesAt) })
            .from(attacks)
            .where(isNull(attacks.result));

        return row?.earliest ?? null;
    }
}
