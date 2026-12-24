import type { March } from "@4x-engine/core";

import type { DomainEventPublisher } from "../domain-event/domain-event-bus.js";
import type { MarchDispatched } from "../domain-event/domain-events.js";

/** Publishes `march.dispatched` for `march`, which the base `baseId` has just sent. */
export function publishMarchDispatched(
    domainEvents: DomainEventPublisher,
    baseId: string,
    march: March
): void {
    domainEvents.publish("march.dispatched", {
        marchId: march.id,
        baseId,
        worldId: march.worldId,
        target: marchTargetOf(march),
        // A rally has the id of its leader's march.
        rally: march.rally
            ? {
                  id: march.rally.id,
                  launchAt: march.rally.launchAt,
                  leads: march.rally.id === march.id,
              }
            : null,
        arrivesAt: march.arrivesAt,
        returnsAt: march.returnsAt,
    });
}

/** What the march goes to, as the events about it name it. */
export function marchTargetOf(march: March): MarchDispatched["target"] {
    if (march.targetBaseId) {
        return { baseId: march.targetBaseId };
    }
    return march.nodeId ? { nodeId: march.nodeId } : { spawnId: march.spawnId! };
}
