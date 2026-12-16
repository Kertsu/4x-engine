import type { Transfer } from "./transfer.js";

export type TransferCursor = Pick<Transfer, "sentAt" | "id">;
export type TransferPageQuery = { after?: TransferCursor; limit: number };

export type TransferRepository = {
    insert(transfer: Transfer): Promise<void>;
    outgoingInFlight(baseId: string, now: Date): Promise<Array<Transfer>>;
    /** Outgoing and incoming shipments in flight, newest sent first with ties by descending id. */
    listInFlight(baseId: string, now: Date, query: TransferPageQuery): Promise<Array<Transfer>>;
    /** Shipments involving this base with arrival in (`after`, `upTo`]. */
    arrivals(baseId: string, after: Date, upTo: Date): Promise<Array<Transfer>>;
    /** Deletes rows older than `before` whose arrival both bases have saved. */
    prune(before: Date): Promise<number>;
};
