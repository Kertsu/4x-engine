import type { Transfer } from "./transfer.js";

export type TransferCursor = Pick<Transfer, "sentAt" | "id">;
export type TransferPageQuery = { after?: TransferCursor; limit: number };

export type TransferRepository = {
    insert(transfer: Transfer): Promise<void>;
    outgoingInFlight(baseId: string, now: Date): Promise<Array<Transfer>>;
    /** Outgoing and incoming shipments in flight, newest sent first with ties by descending id. */
    listInFlight(baseId: string, now: Date, query: TransferPageQuery): Promise<Array<Transfer>>;
    /** Shipments to this base that arrive at exactly `at` and haven't landed yet. */
    landingAt(baseId: string, at: Date): Promise<Array<Transfer>>;
    /**
     * Deletes the shipment and returns it, or null when it's gone. For whoever lands it or sends it
     * back, in the transaction that takes its arrival off the list.
     */
    take(id: string): Promise<Transfer | null>;
    /** Deletes rows older than `before` whose arrival both bases have saved. */
    prune(before: Date): Promise<number>;
};
