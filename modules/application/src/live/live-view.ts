import type { Report } from "@4x-engine/core";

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
};

/** The hello of a base at `version`, with its inbox newest first. */
export function toLiveHello(
    base: { id: string; version: number },
    inbox: ReadonlyArray<Report>
): LiveHello {
    return {
        type: "hello",
        base: { id: base.id, version: base.version },
        inbox: {
            unread: inbox.filter((report) => !report.read).length,
            latestId: inbox[0]?.id ?? null,
        },
    };
}
