import type { Transfer, TransferPageQuery, TransferRepository } from "@4x-engine/core";
import { and, desc, eq, exists, gt, gte, lt, lte, or, type SQLWrapper } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { colonies, transfers } from "../schema.js";

export function transfersInvolving(colonyId: string | SQLWrapper) {
    return or(eq(transfers.fromColonyId, colonyId), eq(transfers.toColonyId, colonyId));
}

export function transferAfterCheckpoint(checkpoint: Date | SQLWrapper) {
    return gt(transfers.arrivesAt, checkpoint);
}

function inFlightAt(now: Date) {
    return and(lte(transfers.sentAt, now), gt(transfers.arrivesAt, now));
}

export class PgTransferRepository implements TransferRepository {
    constructor(private readonly db: Executor) {}

    async insert(transfer: Transfer): Promise<void> {
        await this.db.insert(transfers).values(transfer);
    }

    outgoingInFlight(colonyId: string, now: Date): Promise<Array<Transfer>> {
        return this.db
            .select()
            .from(transfers)
            .where(and(eq(transfers.fromColonyId, colonyId), inFlightAt(now)));
    }

    listInFlight(
        colonyId: string,
        now: Date,
        { after, limit }: TransferPageQuery
    ): Promise<Array<Transfer>> {
        const older =
            after &&
            or(
                lt(transfers.sentAt, after.sentAt),
                and(eq(transfers.sentAt, after.sentAt), lt(transfers.id, after.id))
            );
        return this.db
            .select()
            .from(transfers)
            .where(and(transfersInvolving(colonyId), inFlightAt(now), older))
            .orderBy(desc(transfers.sentAt), desc(transfers.id))
            .limit(limit);
    }

    arrivals(colonyId: string, after: Date, upTo: Date): Promise<Array<Transfer>> {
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
