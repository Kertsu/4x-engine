/** Where a device's app comes from, as for a pack's minClientVersion. */
export const DEVICE_PLATFORMS = ["android", "ios", "web"] as const;

export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

/**
 * The most devices an account keeps. Registering another forgets the one registered longest ago,
 * which most likely is a phone the player no longer has.
 */
export const MAX_DEVICES_PER_ACCOUNT = 10;

/**
 * A device that gets the pushes of an account while the session that registered it lasts. The
 * token is a secret: it reaches the adapter, and nothing else, not a log, an error or an answer.
 */
export type NotificationDevice = {
    accountId: string;
    /** The client's own name for the device, unique within the account. */
    deviceId: string;
    /** The session that registered it last. Its end ends the device's pushes. */
    sessionId: string;
    platform: DevicePlatform;
    /** What the push service knows the app on the device by. */
    token: string;
    registeredAt: Date;
};
