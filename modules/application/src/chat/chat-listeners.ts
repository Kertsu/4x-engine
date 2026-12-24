import { chatChannelKey } from "@4x-engine/core";

import type { DomainEventBus } from "../domain-event/domain-event-bus.js";

/** What chat does when other features tell it something happened. */
export function listenForChat(domainEvents: DomainEventBus): void {
    // A new base, and a new member also when it comes back, has read what is there at that moment:
    // by the channel's seq, since servers' clocks differ. A channel without a message yet gets no
    // mark, and then everything counts, which is all after it.
    domainEvents.listen("base.founded", async ({ payload }, { repositories }) => {
        await repositories.chat.markRead(
            chatChannelKey({ kind: "world", worldId: payload.homeWorldId }),
            payload.baseId
        );
    });
    domainEvents.listen("alliance.member-joined", async ({ payload }, { repositories }) => {
        await repositories.chat.markRead(
            chatChannelKey({ kind: "alliance", allianceId: payload.allianceId }),
            payload.baseId
        );
    });
    // The disband holds every member's base, as each of their posts does: no post is in progress,
    // and one that waits finds no alliance.
    domainEvents.listen("alliance.disbanded", async ({ payload }, { repositories }) => {
        await repositories.chat.deleteChannel(
            chatChannelKey({ kind: "alliance", allianceId: payload.allianceId })
        );
    });
}
