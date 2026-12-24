import type { Transfer, TransferPageQuery, TransferRepository } from "@4x-engine/core";
import { and, desc, eq, getTableColumns, gt, lt, lte, or } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { transfers } from "../schema.js";

const { lazyArrivesAt: _lazyArrivesAt, ...shipment } = getTableColumns(transfers);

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
            .where(
                and(
                    or(eq(transfers.fromBaseId, baseId), eq(transfers.toBaseId, baseId)),
                    inFlightAt(now),
                    older
                )
            )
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
}
