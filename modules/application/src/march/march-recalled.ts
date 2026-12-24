import type { March } from "@4x-engine/core";

import type { DomainEventPublisher } from "../domain-event/domain-event-bus.js";
import { marchTargetOf } from "./march-dispatched.js";

/** Publishes `march.recalled` for `march`, which the base `baseId` has just called back. */
export function publishMarchRecalled(
    domainEvents: DomainEventPublisher,
    baseId: string,
    march: March
): void {
    domainEvents.publish("march.recalled", {
        marchId: march.id,
        baseId,
        target: marchTargetOf(march),
    });
}
