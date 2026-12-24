import type { NotificationSource } from "./notification-listeners.js";

/**
 * `scout.incoming`: due as soon as a scout has landed at a base, for that base. It says what the
 * `base.scouted` report says. Nothing may ask for it when the scout sets out: a push tells when it
 * was asked for, and the target never learns when that was.
 */
export const scoutIncomingSource: NotificationSource<"scout.landed"> = ({
    payload: { scoutId, senderBaseId, targetBaseId, arrivesAt },
}) => [
    {
        schedule: {
            sourceKey: `scout:${scoutId}:incoming`,
            baseId: targetBaseId,
            deliverAt: "now",
            data: { senderBaseId, arrivesAt: arrivesAt.toISOString() },
        },
    },
];
