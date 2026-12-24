import type { TriggerSources } from "./notification-listeners.js";

const keyOf = (scoutId: string) => `scout:${scoutId}:incoming`;

/**
 * `scout.incoming`: due when the scout arrives, for the base it reads, which can't see it in the
 * game any sooner. It says what the report of that moment (`base.scouted`) does. A recall takes it
 * back.
 */
export const scoutIncomingSources: TriggerSources = {
    "scout.dispatched": ({ payload: { scoutId, baseId, targetBaseId, arrivesAt } }) => [
        {
            schedule: {
                sourceKey: keyOf(scoutId),
                baseId: targetBaseId,
                deliverAt: arrivesAt,
                data: { senderBaseId: baseId, arrivesAt: arrivesAt.toISOString() },
            },
        },
    ],
    "scout.recalled": ({ payload: { scoutId } }) => [{ cancel: keyOf(scoutId) }],
};
