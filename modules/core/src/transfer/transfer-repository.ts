import type { Transfer } from "./transfer.js";

export type TransferRepository = {
    insert(transfer: Transfer): Promise<void>;
    /** Shipments involving this colony with arrival in (`after`, `upTo`]. */
    arrivals(colonyId: string, after: Date, upTo: Date): Promise<Transfer[]>;
    /** Deletes rows older than `before` whose arrival both colonies have saved. */
    prune(before: Date): Promise<number>;
};
