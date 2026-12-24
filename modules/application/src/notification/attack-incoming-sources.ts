import type { TriggerSources } from "./notification-listeners.js";

const keyOf = (marchId: string) => `march:${marchId}:incoming`;

/**
 * `attack.incoming`: due as soon as a march sets out to attack a base, for that base. It says what
 * the base's view lists as `incoming` from then on. A recall takes it back. A rally's march asks
 * for nothing: the rally has a trigger of its own.
 */
export const attackIncomingSources: TriggerSources = {
    "march.dispatched": ({ payload: { marchId, baseId, target, rally, arrivesAt } }) =>
        "baseId" in target && !rally
            ? [
                  {
                      schedule: {
                          sourceKey: keyOf(marchId),
                          baseId: target.baseId,
                          deliverAt: "now",
                          data: { attackerBaseId: baseId, arrivesAt: arrivesAt.toISOString() },
                      },
                  },
              ]
            : [],
    "march.recalled": ({ payload: { marchId, target } }) =>
        "baseId" in target ? [{ cancel: keyOf(marchId) }] : [],
};
