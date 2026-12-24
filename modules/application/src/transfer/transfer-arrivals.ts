import {
    landTransfer,
    recordTransferSent,
    reportTransferReturned,
    returnTransfer,
    TRANSFER_ARRIVAL_KIND,
    type Base,
    type Transfer,
} from "@4x-engine/core";

import type { ArrivalContext, ArrivalKind } from "../arrival/arrival-kinds.js";

/**
 * How a shipment lands (see docs/content-pack/transfers.md#landing): the receiver is credited, both
 * sides get their report and the sender its facts, in the transaction that takes the arrival off
 * the list and deletes the shipment. It lists both bases, so nothing else says who is involved. A
 * landing publishes `transfer.landed`.
 */
export const transferArrivals: ArrivalKind = {
    kind: TRANSFER_ARRIVAL_KIND,
    async apply(context) {
        const transfer = await takeTransfer(context);
        if (!transfer) {
            throw new Error(`the transfer of arrival ${context.arrival.id} is gone`);
        }

        const { pack, repositories } = context;
        const { sender, receiver } = sidesOf(context, transfer);
        const { id: transferId, fromBaseId, toBaseId, delivered, arrivesAt } = transfer;
        repositories.domainEvents.publish("transfer.landed", {
            transferId,
            fromBaseId,
            toBaseId,
            delivered,
            arrivesAt,
        });
        return [recordTransferSent(pack, sender, transfer), landTransfer(pack, receiver, transfer)];
    },
    async end(context) {
        const transfer = await takeTransfer(context);
        // Without its row nobody knows what to give back. Its bases must be free all the same.
        if (!transfer) {
            return [];
        }

        const { sender, receiver } = sidesOf(context, transfer);
        return [returnTransfer(sender, transfer), reportTransferReturned(receiver, transfer)];
    },
};

/** Deletes the shipment and returns it: whatever saves this has landed it or sent it back. */
function takeTransfer({ arrival, repositories }: ArrivalContext): Promise<Transfer | null> {
    return repositories.transfers.take(arrival.id);
}

function sidesOf(
    { arrival, bases }: ArrivalContext,
    { fromBaseId, toBaseId }: Transfer
): { sender: Base; receiver: Base } {
    const sender = bases.get(fromBaseId);
    const receiver = bases.get(toBaseId);
    if (!sender || !receiver) {
        throw new Error(`arrival ${arrival.id} doesn't list both bases of its transfer`);
    }

    return { sender, receiver };
}
