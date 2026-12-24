import { MS_PER_HOUR, type Clock, type NotificationTrigger } from "@4x-engine/core";
import type { FastifyBaseLogger } from "fastify";

/** Why a push didn't get through. Holds nothing of the request, nor of Google's answer. */
export type FcmProblem = {
    /** An error code of FCM, or what else went wrong: "TIMEOUT", "HTTP 403". */
    reason: string;
    /** The trigger, when the message itself was refused. */
    type?: NotificationTrigger;
};

/** How often one problem is logged at most, however many pushes it holds up. */
const LOG_INTERVAL_MS = MS_PER_HOUR;

/**
 * Logs why pushes don't get through: each problem when it first comes up, then at most once an hour
 * while it lasts, with how often it came up since the last line. `findLog` gives none before the
 * server has its log.
 */
export function fcmLog(
    findLog: () => FastifyBaseLogger | undefined,
    clock: Clock
): (problem: FcmProblem) => void {
    const seen = new Map<string, { loggedAt: number; count: number }>();

    return ({ reason, type }) => {
        const key = `${reason} ${type ?? ""}`;
        const now = clock.now().getTime();
        const last = seen.get(key);
        const sinceLast = last ? now - last.loggedAt : Infinity;
        // A clock that went back lets a line through, rather than none until it catches up.
        if (last && sinceLast >= 0 && sinceLast < LOG_INTERVAL_MS) {
            last.count += 1;
            return;
        }

        findLog()?.warn(
            { reason, type, count: (last?.count ?? 0) + 1 },
            "FCM didn't take a push; the same reason is logged at most once an hour"
        );
        seen.set(key, { loggedAt: now, count: 0 });
    };
}
