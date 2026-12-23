import type { Report } from "@4x-engine/core";

/**
 * How far each kind of item on the alliance feed has come. A client that sees a gap, or reads
 * again after `resync`, fetches what it missed through the HTTP route of that kind.
 */
export type AllianceFeedCursor = {
    /** The alliance's membership version: it rises by one with each join, leave or kick. */
    members: number;
    /** The newest announcement as `<postedAt>/<id>`, as the route's cursor; null for none. */
    announcements: string | null;
    /** The rally the alliance started last as `<startedAt>/<id>`; null for none. */
    rallies: string | null;
};

/** The alliance a socket's base is in, and where its feed stands. */
export type LiveAllianceView = { id: string; feedCursor: AllianceFeedCursor };

/**
 * The first message on every live socket: where each of its topics stands. The client re-reads its
 * base after it, whatever `version` says, because the version rises only when the base itself is
 * saved (see docs/live-updates.md).
 */
export type LiveHello = {
    type: "hello";
    base: { id: string; version: number };
    inbox: {
        /** Unread reports among those the inbox shows. */
        unread: number;
        /** The newest report the inbox shows, or null when it is empty. */
        latestId: string | null;
    };
    /** The base's alliance, or null when it is in none. */
    alliance: LiveAllianceView | null;
};

/** The hello of a base at `version`, with its inbox newest first, and its alliance. */
export function toLiveHello(
    base: { id: string; version: number },
    inbox: ReadonlyArray<Report>,
    alliance: LiveAllianceView | null
): LiveHello {
    return {
        type: "hello",
        base: { id: base.id, version: base.version },
        inbox: {
            unread: inbox.filter((report) => !report.read).length,
            latestId: inbox[0]?.id ?? null,
        },
        alliance,
    };
}

/** A rally's place on the alliance feed, `<startedAt>/<id>`. */
export function toRallyCursor({ startedAt, id }: { startedAt: Date; id: string }): string {
    return `${startedAt.toISOString()}/${id}`;
}
