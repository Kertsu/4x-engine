import type { Transfer, TransferRepository } from "@4x-engine/core";
import { and, eq, exists, gt, gte, lt, lte, or, type SQLWrapper } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { colonies, transfers } from "../schema.js";

export function transfersInvolving(colonyId: string | SQLWrapper) {
    return or(eq(transfers.fromColonyId, colonyId), eq(transfers.toColonyId, colonyId));
}

export function transferAfterCheckpoint(checkpoint: Date | SQLWrapper) {
    return gt(transfers.arrivesAt, checkpoint);
}

export class PgTransferRepository implements TransferRepository {
    constructor(private readonly db: Executor) {}

    async insert(transfer: Transfer): Promise<void> {
        await this.db.insert(transfers).values(transfer);
    }

    arrivals(colonyId: string, after: Date, upTo: Date): Promise<Transfer[]> {
        return this.db
            .select()
            .from(transfers)
            .where(
                and(
                    transfersInvolving(colonyId),
                    transferAfterCheckpoint(after),
                    lte(transfers.arrivesAt, upTo)
                )
            );
    }

    async prune(before: Date): Promise<number> {
        const savedArrival = (colonyId: SQLWrapper) =>
            exists(
                this.db
                    .select({ id: colonies.id })
                    .from(colonies)
                    .where(
                        and(
                            eq(colonies.id, colonyId),
                            gte(colonies.resourcesAt, transfers.arrivesAt)
                        )
                    )
            );
        const removed = await this.db
            .delete(transfers)
            .where(
                and(
                    lt(transfers.arrivesAt, before),
                    savedArrival(transfers.fromColonyId),
                    savedArrival(transfers.toColonyId)
                )
            )
            .returning({ id: transfers.id });
        return removed.length;
    }
}
