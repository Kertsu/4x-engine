/** What `X-Client-Platform` may say. `other` is any app that has no floor of its own. */
export const CLIENT_PLATFORMS = ["ios", "android", "web", "other"] as const;

export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number];

/** The platforms a pack can set a floor for. */
export const FLOOR_PLATFORMS = [
    "ios",
    "android",
    "web",
] as const satisfies ReadonlyArray<ClientPlatform>;

export type FloorPlatform = (typeof FLOOR_PLATFORMS)[number];

/** The longest client version, build metadata included. */
export const MAX_CLIENT_VERSION_LENGTH = 32;

/**
 * An app version such as `1.4.0`: `text` as written, `numbers` without leading zeros. Numbers are
 * kept as digits, so a long one loses none of them.
 */
export type ClientVersion = { text: string; numbers: ReadonlyArray<string> };

/** Numbers with dots between them, then optional build metadata after `+`, which counts for nothing. */
const CLIENT_VERSION = /^(\d+(?:\.\d+)*)(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Reads an app version, such as `1.4.0` or `1.4.0+321`: at most 32 characters, numbers with dots
 * between them, and anything after a `+` ignored. Null for anything else, such as `v1.4`,
 * `1.4.0-beta`, a blank or a space.
 */
export function parseClientVersion(text: string): ClientVersion | null {
    if (text.length > MAX_CLIENT_VERSION_LENGTH) {
        return null;
    }
    const match = CLIENT_VERSION.exec(text);
    if (!match) {
        return null;
    }

    return { text, numbers: match[1].split(".").map((number) => number.replace(/^0+(?=\d)/, "")) };
}

/** Reads a platform in any case, such as `iOS`. Null for one that isn't listed. */
export function parseClientPlatform(text: string): ClientPlatform | null {
    const platform = text.toLowerCase();

    return CLIENT_PLATFORMS.find((known) => known === platform) ?? null;
}

/**
 * Below 0 when `a` is older than `b`, 0 when they are the same, above 0 when it is newer. Number
 * by number, a missing one counting as 0: `1.10` is newer than `1.9.9`, and `1.4` is `1.4.0`.
 */
export function compareClientVersions(a: ClientVersion, b: ClientVersion): number {
    const length = Math.max(a.numbers.length, b.numbers.length);
    for (let index = 0; index < length; index++) {
        const difference = compareDigits(a.numbers[index] ?? "0", b.numbers[index] ?? "0");
        if (difference !== 0) {
            return difference;
        }
    }

    return 0;
}

/** Compares two whole numbers written without leading zeros, of any length. */
function compareDigits(a: string, b: string): number {
    if (a.length !== b.length) {
        return a.length - b.length;
    }

    return a < b ? -1 : a > b ? 1 : 0;
}
