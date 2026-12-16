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

/** A shipment occupies a slot from dispatch up to, but not including, its arrival. */
export function isTransferInFlight(transfer: Transfer, now: Date): boolean {
    return transfer.sentAt <= now && now < transfer.arrivesAt;
}
