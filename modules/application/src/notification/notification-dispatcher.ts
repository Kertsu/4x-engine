import { randomUUID } from "node:crypto";

import {
    addMilliseconds,
    addSeconds,
    collapsedUntil,
    enabledNotificationTriggers,
    isNotificationExpired,
    MAX_SEND_ATTEMPTS,
    MS_PER_SECOND,
    retryDelaySeconds,
    wantsNotification,
    type ClaimedNotification,
    type Clock,
    type ContentPack,
    type DeviceRegistrationVersion,
    type NotificationAdapter,
    type NotificationMessage,
    type NotificationOutcome,
    type NotificationSendResult,
    type NotificationTarget,
    type RegisteredNotificationTarget,
    type UnitOfWork,
} from "@4x-engine/core";

/** How many pushes one claim takes: they are sent side by side. */
export const NOTIFICATION_BATCH_SIZE = 50;

/**
 * How many pushes of triggers that the pack doesn't enable one pass ends at most. They are due no
 * more, so the next pass ends others.
 */
const MAX_NOT_ENABLED_PER_PASS = 1000;

/** How many claims one pass makes at most, so a pass ends and the server can stop. */
const MAX_BATCHES_PER_PASS = 20;

/** How long one send may take: then it counts as failed, whatever the adapter does. */
export const SEND_TIMEOUT_MS = 10 * MS_PER_SECOND;

/**
 * How long a claim holds its pushes: their sends (SEND_TIMEOUT_MS), and the save of their outcome.
 * That is two units of work at most, and each may wait in the prompt lane for one unit of arrivals:
 * 40 seconds with the default limits, 5 for its connection, 30 for its transaction and 5 for an
 * answer. The second also waits about a second for its rows. A push still claimed when the lease
 * ends, because its server died, is claimed again.
 */
export const NOTIFICATION_LEASE_MS = 120 * MS_PER_SECOND;

/** A send that took longer than SEND_TIMEOUT_MS. */
class SendTimedOut extends Error {}

export type DispatcherOptions = {
    /** SEND_TIMEOUT_MS unless a test shortens it. */
    sendTimeoutMs?: number;
    /**
     * Where the outcomes of sends are saved, unless that is where pushes are claimed. A server
     * whose pack is outdated, or whose clock is wrong, starts no other unit of work, but what it
     * sent has to be saved all the same, or another server sends it again.
     */
    savesOn?: UnitOfWork;
};

/** What one pass did, by outcome. */
export type DispatchCounts = {
    sent: number;
    /** Not sent: turned off or not enabled, expired, or without a device to send to. */
    skipped: number;
    /** Sent within `collapseSeconds` of its key's last push: due again when that window ends. */
    postponed: number;
    /** Failed, to be tried again later. */
    retried: number;
    /** Failed for the last time, and dropped. */
    failed: number;
    /** Claimed, then given back because the server is stopping. */
    released: number;
    /** Devices forgotten because the service said their tokens no longer work. */
    deadDevices: number;
};

/** What one claimed push came to, how it counts, and the tokens it found dead. */
type Delivery = {
    outcome: NotificationOutcome;
    count: Exclude<keyof DispatchCounts, "deadDevices" | "postponed">;
    deadRegistrations: ReadonlyArray<DeviceRegistrationVersion>;
};

/**
 * Sends the pushes that are due, through the adapter: at least once, unless they fail
 * MAX_SEND_ATTEMPTS times. A pass claims a batch in one unit of work, sends it with no
 * transaction or connection open, and saves the outcomes in another, until nothing is due.
 * Several at once, on one server or several, never claim the same push, and a claim's lease
 * lets another take a push whose server died (see docs/content-pack/notifications.md).
 *
 * Its units of work take no work lock: nothing that runs alone reads or changes a push or a device,
 * and a save that waited behind a long step of maintenance would fail, and its pushes go twice.
 */
export class NotificationDispatcher {
    constructor(
        private readonly pack: ContentPack,
        /** The hash of the pack's version, by which the database knows the active one. */
        private readonly packHash: string,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly adapter: NotificationAdapter,
        /** How long a session lasts after its last refresh: its devices get pushes meanwhile. */
        private readonly sessionLifetimeMs: number,
        { sendTimeoutMs = SEND_TIMEOUT_MS, savesOn = unitOfWork }: DispatcherOptions = {}
    ) {
        this.sendTimeoutMs = sendTimeoutMs;
        this.savesOn = savesOn;
    }

    private readonly sendTimeoutMs: number;
    private readonly savesOn: UnitOfWork;

    /**
     * Sends what is due. Once `stopping` is aborted it claims nothing more, gives back what it
     * claimed and hasn't started to send, saves the outcome of the sends in progress, and throws
     * the signal's reason.
     */
    async dispatch(stopping?: AbortSignal): Promise<DispatchCounts> {
        const counts: DispatchCounts = {
            sent: 0,
            skipped: 0,
            postponed: 0,
            retried: 0,
            failed: 0,
            released: 0,
            deadDevices: 0,
        };

        for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch += 1) {
            stopping?.throwIfAborted();
            const claimed = await this.claim({ first: batch === 0 });
            counts.skipped += claimed.notEnabled;
            counts.postponed += claimed.postponed;
            const deliveries = await Promise.all(
                claimed.toSend.map((push) => this.deliver(push, claimed.targets, stopping))
            );
            // Also when stopping: otherwise a push sent now would be sent again after its lease.
            counts.deadDevices += await this.save(deliveries);
            for (const { count } of deliveries) {
                counts[count] += 1;
            }
            if (claimed.pushes.length < NOTIFICATION_BATCH_SIZE) {
                break;
            }
        }

        stopping?.throwIfAborted();
        return counts;
    }

    /**
     * Claims a batch of the pushes that the pack enables. The first claim of a pass also ends the
     * due pushes it doesn't enable, unless another pack is the active one: then a server that runs
     * that pack may know them, and this one, which will soon notice that it is outdated, leaves
     * them.
     *
     * Those that their key's last push holds back are postponed in the same transaction: nobody
     * sees them claimed, so a change of their key never counts them as being sent.
     */
    private claim({ first }: { first: boolean }) {
        return this.unitOfWork.runWithoutWorkLock(async ({ notifications }) => {
            // Read here, so that a wait for the lane before it takes nothing from the lease.
            const now = this.clock.now();
            const triggers = enabledNotificationTriggers(this.pack);
            const notEnabled = first
                ? await notifications.skipNotEnabled({
                      now,
                      triggers,
                      packHash: this.packHash,
                      limit: MAX_NOT_ENABLED_PER_PASS,
                  })
                : 0;
            const pushes = await notifications.claimDue({
                now,
                triggers,
                claimId: randomUUID(),
                leaseUntil: addMilliseconds(now, NOTIFICATION_LEASE_MS),
                limit: NOTIFICATION_BATCH_SIZE,
            });
            const postponed = pushes.flatMap(({ trigger, sourceKey, claimId, lastSentAt }) => {
                const dueAt = collapsedUntil(this.pack, trigger, lastSentAt, now);
                return dueAt
                    ? [{ kind: "postponed" as const, sourceKey, claimId, lastSentAt, dueAt }]
                    : [];
            });
            await notifications.finish(postponed, { waitForHeld: false });
            const waiting = new Set(postponed.map(({ sourceKey }) => sourceKey));
            const toSend = pushes.filter(({ sourceKey }) => !waiting.has(sourceKey));
            const accountIds = [...new Set(toSend.map(({ accountId }) => accountId))];
            const targets = await notifications.listTargets(
                accountIds,
                addMilliseconds(now, -this.sessionLifetimeMs)
            );

            return { pushes, toSend, targets, notEnabled, postponed: postponed.length };
        });
    }

    private async deliver(
        push: ClaimedNotification,
        targets: ReadonlyArray<RegisteredNotificationTarget>,
        stopping?: AbortSignal
    ): Promise<Delivery> {
        const { id, trigger, baseId, worldId, data, createdAt } = push;
        const { sourceKey, claimId, lastSentAt } = push;
        const claim = { sourceKey, claimId, lastSentAt };
        const now = this.clock.now();
        const own = targets.filter(({ accountId }) => accountId === push.accountId);
        if (
            !wantsNotification(this.pack, trigger, push.disabled) ||
            isNotificationExpired(data, now) ||
            own.length === 0
        ) {
            const outcome = { ...claim, kind: "skipped", at: now } as const;
            return { outcome, count: "skipped", deadRegistrations: [] };
        }
        if (stopping?.aborted) {
            const outcome = { ...claim, kind: "released", dueAt: now } as const;
            return { outcome, count: "released", deadRegistrations: [] };
        }

        try {
            const message = { id, type: trigger, baseId, worldId, data, createdAt };
            const { deadTokens } = await this.send(
                message,
                own.map(({ deviceId, platform, token }) => ({ deviceId, platform, token }))
            );
            const dead = new Set(deadTokens);
            const deadRegistrations = own
                .filter(({ token }) => dead.has(token))
                .map(({ accountId, deviceId, registrationVersion }) => ({
                    accountId,
                    deviceId,
                    registrationVersion,
                }));
            const outcome = { ...claim, kind: "sent", at: this.clock.now() } as const;
            return { outcome, count: "sent", deadRegistrations };
        } catch {
            // The error may come from the push service, with a token in it: it is not kept.
            const at = this.clock.now();
            const retryAt = addSeconds(at, retryDelaySeconds(push.attempts));
            if (push.attempts >= MAX_SEND_ATTEMPTS) {
                const outcome = { ...claim, kind: "failed", at, nextAt: retryAt } as const;
                return { outcome, count: "failed", deadRegistrations: [] };
            }

            const outcome = { ...claim, kind: "retry", dueAt: retryAt } as const;
            return { outcome, count: "retried", deadRegistrations: [] };
        }
    }

    /**
     * Sends through the adapter, and rejects with SendTimedOut once the send has taken
     * `sendTimeoutMs`, whatever the adapter does with its signal. What the send does after that
     * changes nothing: the race has a handler for its result, which drops it, also a rejection.
     */
    private async send(
        message: NotificationMessage,
        targets: ReadonlyArray<NotificationTarget>
    ): Promise<NotificationSendResult> {
        const abort = new AbortController();
        const sending = Promise.resolve().then(() =>
            this.adapter.send(message, targets, abort.signal)
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
                abort.abort(new SendTimedOut());
                reject(new SendTimedOut());
            }, this.sendTimeoutMs);
        });
        try {
            return await Promise.race([sending, timedOut]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Saves the outcomes, and forgets the dead devices. Returns how many it forgot. The rows an
     * action holds are saved in a unit of their own that waits about a second for them: if that
     * runs out, only those are sent again after the lease. The devices come last, as only the
     * outcomes have to be saved within the lease, but also when that second unit fails.
     */
    private async save(deliveries: ReadonlyArray<Delivery>): Promise<number> {
        if (deliveries.length === 0) {
            return 0;
        }

        const held = await this.savesOn.runWithoutWorkLock(({ notifications }) =>
            notifications.finish(
                deliveries.map(({ outcome }) => outcome),
                { waitForHeld: false }
            )
        );
        let forgotten = 0;
        try {
            if (held.length > 0) {
                await this.savesOn.runWithoutWorkLock(({ notifications }) =>
                    notifications.finish(held, { waitForHeld: true })
                );
            }
        } finally {
            forgotten = await this.forgetDeadRegistrations(deliveries);
        }

        return forgotten;
    }

    /** A cleanup failure must not undo completed sends or turn them into retries. */
    private async forgetDeadRegistrations(deliveries: ReadonlyArray<Delivery>): Promise<number> {
        const unique = new Map<string, DeviceRegistrationVersion>();
        for (const { deadRegistrations } of deliveries) {
            for (const registration of deadRegistrations) {
                const { accountId, deviceId, registrationVersion } = registration;
                unique.set(
                    JSON.stringify([accountId, deviceId, registrationVersion]),
                    registration
                );
            }
        }
        if (unique.size === 0) {
            return 0;
        }

        try {
            return await this.savesOn.runWithoutWorkLock(({ notifications }) =>
                notifications.deleteDeadRegistrations([...unique.values()])
            );
        } catch {
            // Best effort: a future send may report the token dead again.
            return 0;
        }
    }
}
