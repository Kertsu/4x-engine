/**
 * The topics of the live socket. The server decides them, from the base a socket is for; a client
 * never names one.
 */

/** Doorbells about the base itself, such as a march sent at it. */
export function baseTopic(baseId: string): string {
    return `base:${baseId}`;
}

/** Doorbells about new reports in the base's inbox. */
export function inboxTopic(baseId: string): string {
    return `inbox:${baseId}`;
}

/** Every topic a socket for this base gets from the moment it connects. */
export function liveTopicsOf(baseId: string): ReadonlyArray<string> {
    return [baseTopic(baseId), inboxTopic(baseId)];
}
