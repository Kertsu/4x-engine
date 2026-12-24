import { z } from "zod";

import type { ContentPack } from "../content/content-pack.js";
import type { Amounts } from "../shared/amounts.js";
import { MS_PER_SECOND, SECONDS_PER_DAY } from "../shared/time.js";
import { NotificationErrors } from "./notification-errors.js";

/**
 * Everything the engine can push to a player, as a pack names it in notifications.json. Each is
 * written where the change that causes it is saved (see docs/content-pack/notifications.md).
 */
export const NOTIFICATION_TRIGGERS = [
    "attack.incoming",
    "scout.incoming",
    "rally.incoming",
    "job.done",
    "march.returned",
    "transfer.received",
    "alliance.invite",
    "alliance.request",
    "alliance.joined",
] as const;

export type NotificationTrigger = (typeof NOTIFICATION_TRIGGERS)[number];

/** The longest a pack may collapse the pushes of one key: a day. */
export const MAX_COLLAPSE_SECONDS = SECONDS_PER_DAY;

const NotificationTriggerSettingsSchema = z.strictObject({
    /**
     * After a push of a key, the next of the same key due within this many seconds waits until
     * the window ends, and goes then with the key's newest data: repeats become one push.
     */
    collapseSeconds: z.number().int().min(0).max(MAX_COLLAPSE_SECONDS).default(0),
    /** Whether a player may turn it off for a base. */
    playerCanDisable: z.boolean().default(true),
});

/**
 * notifications.json: the triggers a pack enables, each with its settings. Without the file, or
 * a trigger in it, the engine pushes nothing of it. A name the engine doesn't know stops the boot.
 */
export const NotificationPackSchema = z.strictObject({
    triggers: z
        .partialRecord(z.enum(NOTIFICATION_TRIGGERS), NotificationTriggerSettingsSchema)
        .default({}),
});

export type NotificationPack = z.infer<typeof NotificationPackSchema>;
export type NotificationTriggerSettings = z.infer<typeof NotificationTriggerSettingsSchema>;

export function isNotificationTrigger(value: string): value is NotificationTrigger {
    return (NOTIFICATION_TRIGGERS as ReadonlyArray<string>).includes(value);
}

/** The settings of `trigger`, or null when the pack doesn't enable it. */
export function notificationSettingsOf(
    pack: ContentPack,
    trigger: NotificationTrigger
): NotificationTriggerSettings | null {
    return pack.notifications?.triggers[trigger] ?? null;
}

/** The triggers the pack enables, in the engine's order. */
export function enabledNotificationTriggers(pack: ContentPack): Array<NotificationTrigger> {
    return NOTIFICATION_TRIGGERS.filter((trigger) => notificationSettingsOf(pack, trigger));
}

/**
 * Whether a base with `disabled` turned off gets `trigger`: the pack enables it, and the player
 * hasn't turned it off where the pack lets them. A trigger they turned off while the pack let them
 * comes back when the pack no longer does.
 */
export function wantsNotification(
    pack: ContentPack,
    trigger: string,
    disabled: ReadonlyArray<string>
): boolean {
    const settings = isNotificationTrigger(trigger) ? notificationSettingsOf(pack, trigger) : null;

    return settings !== null && !(settings.playerCanDisable && disabled.includes(trigger));
}

/**
 * Requires that a player may turn off every trigger of `disabled`. Throws
 * `NOTIFICATION_NOT_DISABLABLE` for one the pack doesn't enable, or doesn't let players turn off.
 */
export function requireDisablable(pack: ContentPack, disabled: ReadonlyArray<NotificationTrigger>) {
    const locked = disabled.filter(
        (trigger) => !notificationSettingsOf(pack, trigger)?.playerCanDisable
    );
    if (locked.length > 0) {
        throw NotificationErrors.NOTIFICATION_NOT_DISABLABLE(
            `players can't turn off ${locked.join(", ")}`
        );
    }
}

/**
 * What a push says besides its trigger, base and world: ids, coordinates, times as ISO text, and
 * amounts by resource. From its `expiresAt` on, if it has one, it isn't sent any more (see
 * isNotificationExpired).
 */
export type NotificationData = Readonly<Record<string, string | number | boolean | null | Amounts>>;

/** Whether what the push tells of has ended by `now`, by the `expiresAt` of its data. */
export function isNotificationExpired({ expiresAt }: NotificationData, now: Date): boolean {
    return typeof expiresAt === "string" && new Date(expiresAt) <= now;
}

/**
 * A push that a change asks for: to the owner of `baseId`, about that base, at `deliverAt` (`now`
 * for a warning, the end for a job). It takes the place of the push of the same `sourceKey` that
 * isn't sent yet, so a later change moves or drops it by the same key.
 */
export type NotificationSchedule = {
    /** Names what the push is about, such as `march:<id>:incoming`; also what collapses. */
    sourceKey: string;
    trigger: NotificationTrigger;
    baseId: string;
    /** `now` is due at once by the server's clock: an action's own `now` may be later than that. */
    deliverAt: Date | "now";
    data: NotificationData;
};

/** What a change does to the outbox: asks for a push, or takes back the one of a key. */
export type NotificationChange = { schedule: NotificationSchedule } | { cancel: string };

/** The source key a change is about. */
export function sourceKeyOf(change: NotificationChange): string {
    return "schedule" in change ? change.schedule.sourceKey : change.cancel;
}

/** A push as the outbox keeps it: whose, about which base and world, and when it is due. */
export type NotificationIntent = Omit<NotificationSchedule, "deliverAt"> & {
    /** New for every version of the key: what the adapter and a client tell pushes apart by. */
    id: string;
    accountId: string;
    /** The base's home world, as one device can have a base in several. */
    worldId: string;
    dueAt: Date;
    createdAt: Date;
};

/**
 * A push that a dispatcher has claimed to send, until its lease ends. `claimId` tells this claim
 * apart from a later one: the outcome of a claim that another has replaced changes nothing.
 */
export type ClaimedNotification = NotificationIntent & {
    claimId: string;
    /** Claims so far, this one included. */
    attempts: number;
    /** When a push of this key was last sent, for collapsing. */
    lastSentAt: Date | null;
    /** The triggers the base's player turned off. */
    disabled: ReadonlyArray<string>;
};

/** What became of a claimed push, by what its claim found. */
export type NotificationOutcome = Pick<
    ClaimedNotification,
    "sourceKey" | "claimId" | "lastSentAt"
> &
    (
        | { kind: "sent" | "skipped"; at: Date }
        /** Dropped. A newer version of its key, asked for during the send, goes from `nextAt` on. */
        | { kind: "failed"; at: Date; nextAt: Date }
        /** The send failed: tried again at `dueAt`. */
        | { kind: "retry"; dueAt: Date }
        /** Not sent, as the server stops: due again at `dueAt`. Not an attempt. */
        | { kind: "released"; dueAt: Date }
        /** Not sent, as `lastSentAt` holds it back: due again at `dueAt`. Not an attempt. */
        | { kind: "postponed"; dueAt: Date }
    );

/**
 * From when the version of a key that replaced a claimed push during its send may go, when that
 * push wasn't sent after all: null when it was, and holds the new version back.
 */
export function nextVersionDueAt(outcome: NotificationOutcome): Date | null {
    switch (outcome.kind) {
        case "sent":
            return null;
        case "skipped":
            return outcome.at;
        case "failed":
            return outcome.nextAt;
        default:
            return outcome.dueAt;
    }
}

/** How often a push is claimed before it is dropped: a lost push changes nothing in the game. */
export const MAX_SEND_ATTEMPTS = 5;

/** The wait before the second try; each one after waits twice as long as the one before. */
export const FIRST_RETRY_SECONDS = 30;

/** The longest wait between two tries. */
export const MAX_RETRY_SECONDS = 3600;

/** How long to wait after the `attempts`-th try failed, before the next one. */
export function retryDelaySeconds(attempts: number): number {
    return Math.min(FIRST_RETRY_SECONDS * 2 ** Math.max(attempts - 1, 0), MAX_RETRY_SECONDS);
}

/**
 * When a push of `trigger` last sent at `lastSentAt` lets the next one of its key go, if that is
 * after `at`; null when it may go at `at`. Within `collapseSeconds` of a send, the key waits for
 * the window's end, and goes then with its newest data: repeats become one push, the last.
 */
export function collapsedUntil(
    pack: ContentPack,
    trigger: string,
    lastSentAt: Date | null,
    at: Date
): Date | null {
    const settings = isNotificationTrigger(trigger) ? notificationSettingsOf(pack, trigger) : null;
    if (!settings || lastSentAt === null) {
        return null;
    }

    const end = new Date(lastSentAt.getTime() + settings.collapseSeconds * MS_PER_SECOND);
    return end > at ? end : null;
}
