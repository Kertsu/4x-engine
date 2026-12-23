/**
 * One live message as a client gets it. `cursor` says how far the topic has come, such as a base's
 * version; a client that sees a gap fetches what it missed. Without `data` the message is a
 * doorbell: the client fetches the news itself, through the HTTP routes.
 */
export type LiveEnvelope = {
    topic: string;
    type: string;
    cursor: string | number;
    data?: unknown;
    /**
     * For a topic whose readers change, such as an alliance's: the version of that set of readers
     * when the message was published. A server passes the message only to readers it knows to be
     * in the set at that version or later, and never sends this field to a client. It stays when
     * the message goes out as a doorbell.
     */
    audience?: number;
};

/** What a publisher sends to a topic; the relay adds the topic. */
export type LiveMessage = Omit<LiveEnvelope, "topic">;

/**
 * Carries live messages to every server, the one that publishes included, so that each passes
 * them on to its own sockets. Messages may be lost: a client re-reads after every connect and
 * after every `missed`.
 */
export type LiveRelay = {
    /**
     * Sends `message` to the subscribers of `topic` on every server. Never throws: a message that
     * can't be sent is reported and dropped, and every server is told of it as `missed`.
     */
    publish(topic: string, message: LiveMessage): Promise<void>;
    /** Gives `receive` every message of `topic` from now on, until the returned function is called. */
    subscribe(topic: string, receive: (envelope: LiveEnvelope) => void): () => void;
    /**
     * Calls `missed` each time messages may have been lost: on the way to this server, once it can
     * receive them again, and when any server's relay dropped one, once that one can send again.
     * A relay may hold a call back for a few seconds, so that many losses close together make few
     * calls; it never drops the last one. Until the returned function is called.
     */
    onMissed(missed: () => void): () => void;
};
