import type {
    RecalledReinforcement,
    Reinforcement,
    ReinforcementRepository,
} from "@4x-engine/core";
import { and, eq, inArray, isNull, lt, not, or } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { fromReinforcementRow } from "../mapper/reinforcement-mapper.js";
import { type colonies, reinforcements } from "../schema.js";

export function reinforcementsForColony(colonyId: string | typeof colonies.id) {
    return or(
        and(eq(reinforcements.senderColonyId, colonyId), not(reinforcements.returned)),
        and(eq(reinforcements.hostColonyId, colonyId), isNull(reinforcements.recalledAt))
    );
}

export class PgReinforcementRepository implements ReinforcementRepository {
    constructor(private readonly db: Executor) {}

    async insert({ recall, ...row }: Reinforcement): Promise<void> {
        await this.db
            .insert(reinforcements)
            .values({ ...row, recalledAt: recall?.at, returnsAt: recall?.returnsAt });
    }

    async findById(id: string): Promise<Reinforcement | null> {
        const [row] = await this.db.select().from(reinforcements).where(eq(reinforcements.id, id));
        return row ? fromReinforcementRow(row) : null;
    }

    async activeInvolving(colonyIds: string[]): Promise<Reinforcement[]> {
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

    async prune(before: Date): Promise<number> {
        const removed = await this.db
            .delete(reinforcements)
            .where(and(reinforcements.returned, lt(reinforcements.returnsAt, before)))
            .returning({ id: reinforcements.id });
        return removed.length;
    }
}
