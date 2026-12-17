import type { LiveMessage, LiveRelay } from "@4x-engine/core";

import type { ListenerContext } from "../domain-event/domain-event-bus.js";

/**
 * How a domain-event listener sends a live message: once the action has committed, never when it
 * rolls back. The message may be lost, and a failure changes nothing for the player.
 */
export class LivePublisher {
    constructor(private readonly relay: LiveRelay) {}

    /** Publishes `message` to `topic` after the commit of the work that delivered the event. */
    publishAfterCommit(
        { afterCommit }: Pick<ListenerContext, "afterCommit">,
        topic: string,
        message: LiveMessage
    ): void {
        afterCommit(() => this.relay.publish(topic, message));
    }
}
