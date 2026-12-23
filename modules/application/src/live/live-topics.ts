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

/**
 * The alliance feed, couriers that every member's socket gets: announcements, members who joined
 * or left, and rallies. A socket follows the alliance its base is in, from join to leave.
 */
export function allianceTopic(allianceId: string): string {
    return `alliance:${allianceId}`;
}

/**
 * Tells the servers that a base's alliance changed, so that its sockets follow the new one. The
 * server reads it; no client ever gets it.
 */
export function membershipTopic(baseId: string): string {
    return `membership:${baseId}`;
}
