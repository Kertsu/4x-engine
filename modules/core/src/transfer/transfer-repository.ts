import type { Transfer } from "./transfer.js";

export type TransferCursor = Pick<Transfer, "sentAt" | "id">;
export type TransferPageQuery = { after?: TransferCursor; limit: number };

export type TransferRepository = {
    insert(transfer: Transfer): Promise<void>;
    outgoingInFlight(colonyId: string, now: Date): Promise<Array<Transfer>>;
    /** Outgoing and incoming shipments in flight, newest sent first with ties by descending id. */
    listInFlight(colonyId: string, now: Date, query: TransferPageQuery): Promise<Array<Transfer>>;
    /** Shipments involving this colony with arrival in (`after`, `upTo`]. */
    arrivals(colonyId: string, after: Date, upTo: Date): Promise<Array<Transfer>>;
    /** Deletes rows older than `before` whose arrival both colonies have saved. */
    prune(before: Date): Promise<number>;
};
