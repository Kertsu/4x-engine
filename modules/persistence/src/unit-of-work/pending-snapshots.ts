import { RetryWork, type Base, type LockWait } from "@4x-engine/core";

import type { Executor } from "../config/database.js";
import type { PgEventRepository, WantedSnapshot } from "../repository/pg-event-repository.js";
import { withLockWait } from "./pg-transaction.js";

/**
 * The event snapshots that the saves of one unit of work need, taken together at its end. Taking
 * one can wait for another transaction that takes the same, so whoever holds one must wait for
 * nothing else: a save only notes what it needs, and the unit of work takes all of them as the
 * last thing before its commit, in one order (see PgEventRepository.takeSnapshots). So its rows may
 * be written in any order before that, without a deadlock over a snapshot.
 */
export class PendingSnapshots {
    private readonly wanted: Array<WantedSnapshot> = [];
    private wait: LockWait | undefined;

    constructor(private readonly db: Executor) {}

    /**
     * Notes every window without a saved snapshot that the base scored or was paid in: it takes
     * the pack's definition, which the base ran by (see core's EventSnapshot).
     */
    noteSaved(base: Base): void {
        for (const { window } of base.events) {
            if (window.snapshot && !window.snapshot.saved) {
                this.wanted.push({ windowId: window.id, definition: window.snapshot.definition });
            }
        }
    }

    /** See EventRepository.limitSnapshotWait. */
    limitWait(wait: LockWait): void {
        this.wait = wait;
    }

    /**
     * Takes what was noted, as the last thing the unit of work does. Throws `RetryWork` when a
     * window has another definition: a server with another pack took it first, and the work runs
     * again by that one.
     */
    async take(events: PgEventRepository): Promise<void> {
        if (this.wanted.length === 0) {
            return;
        }

        const taken = await withLockWait(this.db, this.wait, () =>
            events.takeSnapshots(this.wanted)
        );
        if ([...taken.values()].some((snapshot) => !snapshot.asked)) {
            throw new RetryWork();
        }
    }
}
