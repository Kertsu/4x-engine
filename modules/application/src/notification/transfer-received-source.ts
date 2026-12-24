import type { NotificationSource } from "./notification-listeners.js";

/**
 * `transfer.received`: due as soon as a shipment has landed, for the base that got it. It says what
 * that base's `transfer.received` report says, and so not how much of it found room. The key is one
 * per receiving base, so many landings can collapse into one push with the newest: the landings at
 * a base are processed in the game's order, so the last one to ask is the newest. A client finds
 * that order by `arrivesAt`, and at one instant by `transferId`. Reads nothing.
 */
export const transferReceivedSource: NotificationSource<"transfer.landed"> = ({
    payload: { transferId, fromBaseId, toBaseId, delivered, arrivesAt },
}) => [
    {
        schedule: {
            sourceKey: `base:${toBaseId}:transfer`,
            baseId: toBaseId,
            deliverAt: "now",
            data: { transferId, fromBaseId, delivered, arrivesAt: arrivesAt.toISOString() },
        },
    },
];
