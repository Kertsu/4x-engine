import {
    addSeconds,
    MS_PER_SECOND,
    SECONDS_PER_DAY,
    type DevicePlatform,
    type NotificationMessage,
    type NotificationTarget,
    type NotificationTrigger,
} from "@4x-engine/core";

/** The longest FCM keeps a message for a phone that is off: 28 days. */
const MAX_LIFETIME_SECONDS = 28 * SECONDS_PER_DAY;

/** How long FCM keeps a push whose data doesn't say until when it helps. */
const DEFAULT_LIFETIME_SECONDS = SECONDS_PER_DAY;

type Delivery = {
    /** Whether it wakes a sleeping phone: only what a player may have to act on at once. */
    urgent: boolean;
    /** Whether it warns of something to come, and so helps nobody after its `arrivesAt`. */
    untilArrival: boolean;
};

const WARNING: Delivery = { urgent: true, untilArrival: true };
const NEWS: Delivery = { urgent: false, untilArrival: false };

/** By trigger, so that a new one has to choose. */
const DELIVERIES: Record<NotificationTrigger, Delivery> = {
    "attack.incoming": WARNING,
    // Pushed when the scout arrives, so its arrival doesn't end it.
    "scout.incoming": { urgent: true, untilArrival: false },
    "rally.incoming": WARNING,
    "job.done": NEWS,
    "march.returned": NEWS,
    "transfer.received": NEWS,
    "alliance.invite": NEWS,
    "alliance.request": NEWS,
    "alliance.joined": NEWS,
};

/**
 * The body of FCM's `messages:send` for one device: data only, every value a string, and nothing a
 * phone would show by itself. `data` is JSON in one field, so that no key of it can meet one that
 * Google reserves, and its values keep their types.
 */
export function fcmRequest(
    message: NotificationMessage,
    { platform, token }: NotificationTarget,
    now: Date
) {
    const { id, type, baseId, worldId, data, createdAt } = message;
    const fields = {
        id,
        type,
        baseId,
        worldId,
        data: JSON.stringify(data),
        createdAt: createdAt.toISOString(),
    };
    const { urgent } = DELIVERIES[type];
    const seconds = lifetimeSeconds(message, now);
    const options = {
        android: () => ({
            android: { priority: urgent ? "HIGH" : "NORMAL", ttl: `${seconds}s` },
        }),
        ios: () => ({ apns: apnsOptions(seconds, now) }),
        web: () => ({
            webpush: { headers: { TTL: String(seconds), Urgency: urgent ? "high" : "normal" } },
        }),
    } satisfies Record<DevicePlatform, () => object>;

    return { message: { token, data: fields, ...options[platform]() } };
}

/** How Apple takes a push that shows nothing: of no other type, and with no higher priority. */
function apnsOptions(seconds: number, now: Date) {
    // 0 tells Apple to try once, and keep nothing.
    const expiration = seconds && Math.floor(addSeconds(now, seconds).getTime() / MS_PER_SECOND);

    return {
        headers: {
            "apns-push-type": "background",
            "apns-priority": "5",
            "apns-expiration": String(expiration),
        },
        payload: { aps: { "content-available": 1 } },
    };
}

/** How long the push helps from `now` on, in whole seconds; 0 for now or never. */
function lifetimeSeconds({ type, data }: NotificationMessage, now: Date): number {
    const ends = [data.expiresAt, DELIVERIES[type].untilArrival ? data.arrivesAt : null].flatMap(
        (end) => (typeof end === "string" ? [Date.parse(end)] : [])
    );
    if (ends.length === 0) {
        return DEFAULT_LIFETIME_SECONDS;
    }

    const seconds = Math.floor((Math.min(...ends) - now.getTime()) / MS_PER_SECOND);
    return Math.min(Math.max(seconds, 0), MAX_LIFETIME_SECONDS);
}
