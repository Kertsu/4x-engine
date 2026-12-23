import { z } from "zod";

import type { ContentPack } from "../content/content-pack.js";
import { SECONDS_PER_DAY } from "../shared/time.js";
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
     * After a push of a key, another of the same key due within this many seconds isn't sent:
     * repeats become one push.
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
