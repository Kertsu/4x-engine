import type { Transfer, TransferPageQuery, TransferRepository } from "@4x-engine/core";
import {
    and,
    desc,
    eq,
    exists,
    getTableColumns,
    gt,
    gte,
    lt,
    lte,
    or,
    type SQLWrapper,
} from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { bases, transfers } from "../schema.js";

const { lazyArrivesAt: _lazyArrivesAt, ...shipment } = getTableColumns(transfers);

export function transfersInvolving(baseId: string | SQLWrapper) {
    return or(eq(transfers.fromBaseId, baseId), eq(transfers.toBaseId, baseId));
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

    outgoingInFlight(baseId: string, now: Date): Promise<Array<Transfer>> {
        return this.db
            .select(shipment)
            .from(transfers)
            .where(and(eq(transfers.fromBaseId, baseId), inFlightAt(now)));
    }

    listInFlight(
        baseId: string,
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
            .select(shipment)
            .from(transfers)
            .where(and(transfersInvolving(baseId), inFlightAt(now), older))
            .orderBy(desc(transfers.sentAt), desc(transfers.id))
            .limit(limit);
    }

    landingAt(baseId: string, at: Date): Promise<Array<Transfer>> {
        return this.db
            .select(shipment)
            .from(transfers)
            .where(and(eq(transfers.toBaseId, baseId), eq(transfers.arrivesAt, at)));
    }

    async take(id: string): Promise<Transfer | null> {
        const [taken] = await this.db
            .delete(transfers)
            .where(eq(transfers.id, id))
            .returning(shipment);
        return taken ?? null;
    }

    async prune(before: Date): Promise<number> {
        const savedArrival = (baseId: SQLWrapper) =>
            exists(
                this.db
                    .select({ id: bases.id })
                    .from(bases)
                    .where(and(eq(bases.id, baseId), gte(bases.resourcesAt, transfers.arrivesAt)))
            );
        const removed = await this.db
            .delete(transfers)
            .where(
                and(
                    lt(transfers.arrivesAt, before),
                    savedArrival(transfers.fromBaseId),
                    savedArrival(transfers.toBaseId)
                )
            )
            .returning({ id: transfers.id });
        return removed.length;
    }
}
