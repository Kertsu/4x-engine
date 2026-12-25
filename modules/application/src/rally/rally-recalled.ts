import type { Rally } from "@4x-engine/core";

import type { DomainEventPublisher } from "../domain-event/domain-event-bus.js";

/** Publishes `rally.recalled` for `rally`, just called off or back, or ended by its arrival. */
export function publishRallyRecalled(
    domainEvents: DomainEventPublisher,
    { id, target }: Rally
): void {
    domainEvents.publish("rally.recalled", {
        rallyId: id,
        target: "baseId" in target ? { baseId: target.baseId } : { spawnId: target.spawnId },
    });
}
