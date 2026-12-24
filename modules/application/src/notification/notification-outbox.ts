import { randomUUID } from "node:crypto";

import {
    sourceKeyOf,
    wantsNotification,
    type Clock,
    type ContentPack,
    type NotificationChange,
    type NotificationSchedule,
    type Repositories,
} from "@4x-engine/core";

/**
 * Writes what changes ask of pushes into the outbox, in the transaction of the change. It writes
 * nothing on a server without an adapter, so pushes that nothing would send don't pile up.
 */
export class NotificationOutbox {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        /** Whether this server has an adapter. */
        private readonly sends: boolean
    ) {}

    /**
     * Applies the changes, the last one of each source key, in ascending order of the keys' UTF-8
     * bytes, the order of Postgres' "C" collation, which a dispatcher saving outcomes locks them
     * in too. So two units of work that change the same keys take turns instead of deadlocking.
     * A push the pack doesn't enable, or the base's player turned off, takes back the one of its
     * key, as it stands for the newest state; so does one for a base that doesn't exist, or whose
     * account was deleted.
     */
    async apply(repositories: Repositories, changes: ReadonlyArray<NotificationChange>) {
        if (!this.sends) {
            return;
        }

        const last = new Map(changes.map((change) => [sourceKeyOf(change), change]));
        for (const key of [...last.keys()].toSorted(byBytes)) {
            const change = last.get(key);
            if (change && "schedule" in change) {
                await this.schedule(repositories, change.schedule);
            } else {
                await repositories.notifications.cancel(key, this.clock.now());
            }
        }
    }

    private async schedule(
        { accounts, bases, notifications }: Repositories,
        { sourceKey, trigger, baseId, deliverAt, data }: NotificationSchedule
    ) {
        const base = await bases.findIdentity(baseId);
        const disabled = base ? await notifications.findDisabledTriggers(baseId) : [];
        if (
            !base ||
            !wantsNotification(this.pack, trigger, disabled) ||
            (await accounts.isDeleted(base.accountId))
        ) {
            await notifications.cancel(sourceKey, this.clock.now());
            return;
        }

        await notifications.schedule({
            id: randomUUID(),
            sourceKey,
            trigger,
            accountId: base.accountId,
            baseId,
            worldId: base.homeWorldId,
            data,
            dueAt: deliverAt,
            createdAt: this.clock.now(),
        });
    }
}

/** Compares two keys by their UTF-8 bytes, as Postgres' "C" collation does. */
function byBytes(a: string, b: string): number {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
}
