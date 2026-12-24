import type { NotificationTarget } from "./notification-adapter.js";
import type { NotificationDevice } from "./notification-device.js";
import type {
    ClaimedNotification,
    NotificationIntent,
    NotificationOutcome,
    NotificationTrigger,
} from "./notification.js";

/** What a dispatcher claims: the due pushes, and the time and id of its claim. */
export type NotificationClaim = {
    now: Date;
    /** The triggers its pack enables: it leaves the pushes of others. */
    triggers: ReadonlyArray<NotificationTrigger>;
    claimId: string;
    /** Until when the claim holds: a push not sent by then is due again. */
    leaseUntil: Date;
    limit: number;
};

/** The due pushes of triggers that a pack doesn't enable, for `skipNotEnabled`. */
export type NotEnabledPushes = {
    now: Date;
    /** The triggers the pack enables. */
    triggers: ReadonlyArray<NotificationTrigger>;
    /** The hash of the pack's version. */
    packHash: string;
    limit: number;
};

/** The exact registration that was selected, without the device token. */
export type DeviceRegistrationVersion = {
    accountId: string;
    deviceId: string;
    /** An opaque value that changes when a device is registered again. */
    registrationVersion: string;
};

export type RegisteredNotificationTarget = NotificationTarget & DeviceRegistrationVersion;

/** Source keys by their UTF-8 bytes: from `from` on, and before `before`; null for no end. */
export type SourceKeyRange = { from: string | null; before: string | null };

/** Whose pushes a base gets: the account that owns it, its home world, and what is turned off. */
export type NotificationRecipient = {
    baseId: string;
    accountId: string;
    worldId: string;
    disabled: ReadonlyArray<string>;
};

export type NotificationRepository = {
    /**
     * Whose pushes these bases get now, in one query. Leaves out a base that doesn't exist, and one
     * whose account was deleted.
     */
    listRecipients(baseIds: ReadonlyArray<string>): Promise<Array<NotificationRecipient>>;
    /**
     * Saves each push in place of the one of the same source key, whatever became of that: one not
     * sent yet is never sent, and one a dispatcher has claimed is sent all the same, but its
     * outcome no longer counts; under a lease that hasn't ended at its `createdAt`, it counts as
     * sent then, for collapsing, until `finish` says that it wasn't. The time of the key's last
     * push stays. Takes one query, and waits for other units of work that changed one of the keys,
     * in the order given: give all the keys of a unit of work, here and to `takeBack`, in ascending
     * order of their UTF-8 bytes, each once.
     */
    schedule(intents: ReadonlyArray<NotificationIntent>): Promise<void>;
    /**
     * Takes back the pushes of the keys that aren't sent yet. One a dispatcher has claimed is sent
     * all the same, but its outcome no longer counts, so it isn't sent again. A key that was sent
     * before, or is being sent under a lease that hasn't ended at `at`, keeps the time of that
     * push, so asking for it again collapses as before.
     *
     * With `forget`, also forgets the pushes about its bases whose keys are in its range, whatever
     * became of them; one a dispatcher has claimed may still go out.
     *
     * Takes the same few queries for any number of rows, and waits for those that another unit of
     * work changes in ascending order of their keys: see `schedule`.
     */
    takeBack(
        sourceKeys: ReadonlyArray<string>,
        at: Date,
        forget?: { baseIds: ReadonlyArray<string>; range: SourceKeyRange }
    ): Promise<void>;
    /**
     * Ends up to `limit` due pushes of triggers other than `triggers`, as `skipped`, while the pack
     * of `packHash` is the database's active one, and returns how many. Otherwise it leaves them
     * all: a newer pack may enable them. Passes over those another unit of work holds.
     */
    skipNotEnabled(pushes: NotEnabledPushes): Promise<number>;
    /**
     * Claims up to `limit` pushes of `triggers` due at `now`, also those whose earlier claim's
     * lease has run out, earliest due first, and passes over those another unit of work holds:
     * each is due again at `leaseUntil`, and counts one more attempt.
     */
    claimDue(claim: NotificationClaim): Promise<Array<ClaimedNotification>>;
    /**
     * The devices of these accounts that get pushes: those whose session isn't revoked and was
     * refreshed after `refreshedAfter`. With their tokens, for the adapter alone.
     */
    listTargets(
        accountIds: ReadonlyArray<string>,
        refreshedAfter: Date
    ): Promise<Array<RegisteredNotificationTarget>>;
    /**
     * Saves what became of claimed pushes, and returns those it didn't save because another unit
     * of work holds their rows. With `waitForHeld`, it waits about a second for those instead,
     * and throws `SERVER_BUSY` after that, so save the others first. Passes over a push whose
     * claim another replaced, or whose key was changed or taken back meanwhile, but for one thing:
     * when such a push wasn't sent, it no longer counts as sent for collapsing, and the key's new
     * version is due at `nextVersionDueAt`, or at its own time when that is later. Takes as many
     * queries for one outcome as for many.
     */
    finish(
        outcomes: ReadonlyArray<NotificationOutcome>,
        options: { waitForHeld: boolean }
    ): Promise<Array<NotificationOutcome>>;
    /** Forgets unchanged registrations without waiting for held rows. Returns how many. */
    deleteDeadRegistrations(
        registrations: ReadonlyArray<DeviceRegistrationVersion>
    ): Promise<number>;
    /**
     * Deletes at most `limit` pushes that ended (sent, skipped, failed) before `finishedBefore`,
     * or were due before `dueBefore` and never ended. Returns how many.
     */
    prune(finishedBefore: Date, dueBefore: Date, limit: number): Promise<number>;
    /** The triggers a player turned off for the base; empty when they never changed any. */
    findDisabledTriggers(baseId: string): Promise<ReadonlyArray<string>>;
    /** Replaces the triggers turned off for the base. */
    saveDisabledTriggers(baseId: string, disabled: ReadonlyArray<string>, at: Date): Promise<void>;
    /**
     * Saves the device in place of the account's device of the same id. A token belongs to one
     * device: the device that had it before, of this account or another, is forgotten. Then
     * forgets the account's devices past `keep`, those registered longest ago first. The caller
     * holds the account's lock (`accounts.lockForSessions`), so the account's devices take turns.
     * Locks the rows it may change first, in one order for all, so accounts that swap tokens don't
     * deadlock. Throws `RetryWork` when another account registers the token for the first time
     * meanwhile.
     */
    registerDevice(device: NotificationDevice, keep: number): Promise<void>;
    /** Forgets the account's device. Returns whether it had one of that id. */
    deleteDevice(accountId: string, deviceId: string): Promise<boolean>;
    /**
     * Forgets what the bases' player set, when their account is deleted. The caller holds the
     * bases' locks, so settings being saved for one are committed, or wait for the caller.
     */
    deleteSettings(baseIds: ReadonlyArray<string>): Promise<void>;
};
