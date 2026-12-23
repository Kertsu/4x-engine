import { chatChannelKey } from "@4x-engine/core";

import type { DomainEventBus } from "../domain-event/domain-event-bus.js";

/** What chat does when other features tell it something happened. */
export function listenForChat(domainEvents: DomainEventBus): void {
    // The disband holds every member's base, as each of their posts does: no post is in progress,
    // and one that waits finds no alliance.
    domainEvents.listen("alliance.disbanded", async ({ payload }, { repositories }) => {
        await repositories.chat.deleteChannel(
            chatChannelKey({ kind: "alliance", allianceId: payload.allianceId })
        );
    });
}
