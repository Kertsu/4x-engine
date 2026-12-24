import { randomUUID } from "node:crypto";

import {
    sourceKeyOf,
    wantsNotification,
    type Clock,
    type ContentPack,
    type NotificationChange,
    type NotificationIntent,
    type Repositories,
} from "@4x-engine/core";

/**
 * Writes what changes ask of pushes into the outbox, in the transaction of the change. The changes
 * are only of triggers that are on (see listenForNotifications).
 */
export class NotificationOutbox {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock
    ) {}

    /**
     * Applies the changes, the last one of each source key, in ascending order of the keys' UTF-8
     * bytes, the order of Postgres' "C" collation, which a dispatcher saving outcomes locks them
     * in too. So two units of work that change the same keys take turns instead of deadlocking.
     * Keys next to each other that are all asked for, or all taken back, are one query or a few,
     * however many they are.
     *
     * A push that the base's player turned off takes back the one of its key, as it stands for the
     * newest state; so does one for a base that doesn't exist, or whose account was deleted.
     *
     * Forgets the pushes about `deletedBaseIds`, the bases of an account that is being deleted, in
     * the same pass, each when its key's turn comes; also on a server without an adapter, since
     * another may have had one.
     */
    async apply(
        repositories: Repositories,
        changes: ReadonlyArray<NotificationChange>,
        deletedBaseIds: ReadonlyArray<string> = []
    ) {
        const { notifications } = repositories;
        const now = this.clock.now();
        const last = new Map(changes.map((change) => [sourceKeyOf(change), change]));
        const intents = await this.intentsOf(repositories, [...last.values()], now);
        const forgets = deletedBaseIds.length > 0;

        let from: string | null = null;
        for (const { takenBack, asked } of batchesOf(
            [...last.keys()].toSorted(byBytes),
            intents,
            forgets
        )) {
            const before = asked[0]?.sourceKey ?? null;
            if (forgets) {
                const range = { from, before };
                await notifications.takeBack(takenBack, now, { baseIds: deletedBaseIds, range });
            } else if (takenBack.length > 0) {
                await notifications.takeBack(takenBack, now);
            }
            if (asked.length > 0) {
                await notifications.schedule(asked);
            }
            from = before;
        }
    }

    /** The pushes to write, by source key: those asked for that somebody gets and wants. */
    private async intentsOf(
        { notifications }: Repositories,
        changes: ReadonlyArray<NotificationChange>,
        now: Date
    ): Promise<Map<string, NotificationIntent>> {
        const asked = changes.flatMap((change) => ("schedule" in change ? [change.schedule] : []));
        if (asked.length === 0) {
            return new Map();
        }

        const baseIds = [...new Set(asked.map(({ baseId }) => baseId))];
        const recipients = new Map(
            (await notifications.listRecipients(baseIds)).map((recipient) => [
                recipient.baseId,
                recipient,
            ])
        );

        return new Map(
            asked.flatMap(({ sourceKey, trigger, baseId, deliverAt, data }) => {
                const recipient = recipients.get(baseId);
                if (!recipient || !wantsNotification(this.pack, trigger, recipient.disabled)) {
                    return [];
                }

                const { accountId, worldId } = recipient;
                const dueAt = deliverAt === "now" ? now : deliverAt;
                const about = { sourceKey, trigger, accountId, baseId, worldId, data };
                return [[sourceKey, { id: randomUUID(), ...about, dueAt, createdAt: now }]];
            })
        );
    }
}

/** Keys to take back, and then the pushes to write, which all have later keys. */
type Batch = { takenBack: Array<string>; asked: Array<NotificationIntent> };

/**
 * The sorted keys in as few batches as keep their order. When pushes are forgotten too, those
 * between two keys have their turn between them, so each batch writes one push at most, and the
 * last one none.
 */
function batchesOf(
    sortedKeys: ReadonlyArray<string>,
    intents: ReadonlyMap<string, NotificationIntent>,
    forgets: boolean
): Array<Batch> {
    let batch: Batch = { takenBack: [], asked: [] };
    const batches = [batch];
    const startNext = () => {
        batch = { takenBack: [], asked: [] };
        batches.push(batch);
    };

    for (const key of sortedKeys) {
        const intent = intents.get(key);
        if (batch.asked.length > 0 && (!intent || forgets)) {
            startNext();
        }
        if (intent) {
            batch.asked.push(intent);
        } else {
            batch.takenBack.push(key);
        }
    }
    if (batch.asked.length > 0 && forgets) {
        startNext();
    }

    return batches;
}

/** Compares two keys by their UTF-8 bytes, as Postgres' "C" collation does. */
function byBytes(a: string, b: string): number {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
}
