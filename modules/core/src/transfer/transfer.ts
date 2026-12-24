import { scheduleArrival, type ScheduledArrival } from "../arrival/arrival.js";
import type { Amounts } from "../shared/amounts.js";

export type Transfer = {
    id: string;
    fromBaseId: string;
    toBaseId: string;
    sent: Amounts;
    delivered: Amounts;
    sentAt: Date;
    arrivesAt: Date;
};

/** The kind of a shipment's arrival on the scheduled list. */
export const TRANSFER_ARRIVAL_KIND = "transfer";

/**
 * The shipment's place on the scheduled list. It has the shipment's own id, so shipments landing at
 * one instant land in the order of their ids.
 */
export function transferArrival({
    id,
    fromBaseId,
    toBaseId,
    arrivesAt,
}: Transfer): ScheduledArrival {
    return scheduleArrival({
        id,
        kind: TRANSFER_ARRIVAL_KIND,
        stage: "transfer",
        dueAt: arrivesAt,
        baseIds: [fromBaseId, toBaseId],
        point: null,
        detailId: id,
    });
}

/**
 * A shipment occupies a slot from the moment it is saved, also when a clock ahead sent it and it
 * starts after `now`, up to, but not including, its arrival.
 */
export function isTransferInFlight(transfer: Transfer, now: Date): boolean {
    return now < transfer.arrivesAt;
}
