import type { Rally } from "@4x-engine/core";

import type { DomainEventPublisher } from "../domain-event/domain-event-bus.js";

/** Publishes `rally.recalled` for `rally`, which was just called off or back, or never set out. */
export function publishRallyRecalled(
    domainEvents: DomainEventPublisher,
    { id, target }: Rally
): void {
    domainEvents.publish("rally.recalled", {
        rallyId: id,
        target: "baseId" in target ? { baseId: target.baseId } : { spawnId: target.spawnId },
    });
}
