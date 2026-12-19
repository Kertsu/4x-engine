import { createPublicKey, type KeyObject } from "node:crypto";

import {
    IdentityErrors,
    MS_PER_SECOND,
    SECONDS_PER_DAY,
    SECONDS_PER_HOUR,
    type Clock,
} from "@4x-engine/core";
import { z } from "zod";

/** How long a fetch of the keys may take, its body included. The player waits meanwhile. */
const KEYS_TIMEOUT_MS = 5 * MS_PER_SECOND;

/** Far more than a key set needs: Google's and Apple's have a few keys of about 0.5 KiB each. */
const MAX_KEYS_BYTES = 64 * 1024;

/** Far more keys than a provider publishes at once. */
const MAX_KEYS = 50;

/** How long keys are kept when the answer doesn't say. */
const DEFAULT_KEYS_SECONDS = SECONDS_PER_HOUR;

/**
 * The least time keys are kept, also when the answer says less: no more than one fetch a minute
 * for the keys' expiry. As long as REFETCH_COOLDOWN_MS, so an expiry never waits for it.
 */
const MIN_KEYS_SECONDS = 60;

/** The longest time keys are kept before they are fetched again, whatever the answer says. */
const MAX_KEYS_SECONDS = SECONDS_PER_DAY;

/**
 * How long keys that have expired are still used while the provider can't be reached. A provider
 * keeps a key in its set for days after it stops signing with it.
 */
const MAX_STALE_MS = SECONDS_PER_DAY * MS_PER_SECOND;

/**
 * The least time between two fetches. A token with a key id that the keys don't have, as after
 * the provider has added one, fetches them again, but no more often than this: tokens with made-up
 * key ids, however many, can't make the server call the provider more than once a minute. Nor can
 * a provider that can't be reached.
 */
const REFETCH_COOLDOWN_MS = MIN_KEYS_SECONDS * MS_PER_SECOND;

/** The fewest bits of an RSA key; jose refuses shorter ones for RS256 too. */
const MIN_RSA_BITS = 2048;

/** A key a key set may have; the ones that can't verify RS256 are skipped. */
const KeySchema = z.looseObject({
    kty: z.unknown(),
    kid: z.unknown(),
    use: z.unknown().optional(),
    alg: z.unknown().optional(),
});
const KeySetSchema = z.looseObject({ keys: z.array(KeySchema).min(1).max(MAX_KEYS) });

type CachedKeys = {
    byId: ReadonlyMap<string, KeyObject>;
    /** By the clock, in milliseconds: when the answer says to fetch them again. */
    expiresAt: number;
};

/** Where a provider publishes its keys, and what to call when they can't be fetched. */
export type ProviderKeysOptions = {
    /** The provider's JSON Web Key Set. */
    url: string;
    /** Why a fetch failed, without anything a client sent. For the log. */
    onFetchFailed?: (reason: string) => void;
    /** For tests; KEYS_TIMEOUT_MS by default. */
    timeoutMs?: number;
};

/**
 * The public keys an identity provider signs its ID tokens with, fetched from its key set and kept
 * as long as its answer's `Cache-Control: max-age` says (within a minute and a day). One fetch at a
 * time, however many sign-ins wait for it, at most one a minute, within KEYS_TIMEOUT_MS and
 * MAX_KEYS_BYTES, and without following a redirect.
 */
export class ProviderKeys {
    private cached: CachedKeys | null = null;
    /** By the clock: when the last fetch started, and whether it worked. */
    private lastFetch: { at: number; failed: boolean } | null = null;
    private fetching: Promise<void> | null = null;

    constructor(
        private readonly options: ProviderKeysOptions,
        private readonly clock: Clock
    ) {}

    /**
     * The RS256 key with this id. Throws `INVALID_CREDENTIAL` when the provider has none, by keys
     * fetched within the last minute, and `IDENTITY_PROVIDER_UNAVAILABLE` when that can't be
     * told: the keys can't be fetched, and none are left, or none with that id.
     */
    async get(keyId: string): Promise<KeyObject> {
        const now = this.clock.now().getTime();
        if (!this.cached || now >= this.cached.expiresAt || !this.cached.byId.has(keyId)) {
            await this.fetchUnlessCooling(now);
        }

        const key = this.cached?.byId.get(keyId);
        if (key && this.isUsable(this.cached, now)) {
            return key;
        }
        if (!this.isUsable(this.cached, now) || this.lastFetch?.failed !== false) {
            throw IdentityErrors.IDENTITY_PROVIDER_UNAVAILABLE(
                "the identity provider's keys can't be fetched; try again later"
            );
        }

        throw IdentityErrors.INVALID_CREDENTIAL("the token isn't signed by the provider");
    }

    /** Whether keys may still be used: until they expire, or a day longer while fetches fail. */
    private isUsable(cached: CachedKeys | null, now: number): cached is CachedKeys {
        if (!cached) {
            return false;
        }

        return (
            now < cached.expiresAt ||
            (this.lastFetch?.failed === true && now < cached.expiresAt + MAX_STALE_MS)
        );
    }

    /** Fetches the keys, or waits for the fetch in progress, unless one started within a minute. */
    private async fetchUnlessCooling(now: number): Promise<void> {
        // A clock that went back lets a fetch through, rather than none until it catches up.
        const sinceLast = this.lastFetch ? now - this.lastFetch.at : Infinity;
        if (!this.fetching && sinceLast >= 0 && sinceLast < REFETCH_COOLDOWN_MS) {
            return;
        }

        this.fetching ??= this.fetchKeys(now).finally(() => {
            this.fetching = null;
        });
        await this.fetching;
    }

    /** Never throws: a failure keeps the keys there were, and is reported to `onFetchFailed`. */
    private async fetchKeys(startedAt: number): Promise<void> {
        this.lastFetch = { at: startedAt, failed: true };
        try {
            const { body, maxAgeSeconds } = await this.download();
            const byId = parseKeySet(body);
            const seconds = Math.min(
                Math.max(maxAgeSeconds ?? DEFAULT_KEYS_SECONDS, MIN_KEYS_SECONDS),
                MAX_KEYS_SECONDS
            );
            this.cached = { byId, expiresAt: startedAt + seconds * MS_PER_SECOND };
            this.lastFetch = { at: startedAt, failed: false };
        } catch (error) {
            this.options.onFetchFailed?.(
                error instanceof KeysFetchError ? error.message : "the key set couldn't be read"
            );
        }
    }

    /** The answer's body, read up to MAX_KEYS_BYTES, and how long it may be kept. */
    private async download(): Promise<{ body: string; maxAgeSeconds: number | undefined }> {
        let response: Response;
        try {
            response = await fetch(this.options.url, {
                redirect: "error",
                signal: AbortSignal.timeout(this.options.timeoutMs ?? KEYS_TIMEOUT_MS),
                headers: { accept: "application/json" },
            });
        } catch (error) {
            throw new KeysFetchError(
                isTimeout(error)
                    ? "the key set didn't arrive in time"
                    : "the key set is unreachable"
            );
        }
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new KeysFetchError(`the key set answered HTTP ${response.status}`);
        }

        const body = await readAtMost(response, MAX_KEYS_BYTES);

        return { body, maxAgeSeconds: maxAgeOf(response.headers) };
    }
}

/** A fetch that failed, with a reason fit for the log. */
class KeysFetchError extends Error {}

function isTimeout(error: unknown): boolean {
    return error instanceof Error && error.name === "TimeoutError";
}

/** The body as text. Throws when it has more than `limit` bytes, or doesn't arrive in time. */
async function readAtMost(response: Response, limit: number): Promise<string> {
    const reader = response.body?.getReader();
    if (!reader) {
        return "";
    }

    const chunks: Array<Uint8Array> = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            size += value.byteLength;
            if (size > limit) {
                await reader.cancel().catch(() => undefined);
                throw new KeysFetchError("the key set is too large");
            }
            chunks.push(value);
        }
    } catch (error) {
        if (error instanceof KeysFetchError) {
            throw error;
        }
        throw new KeysFetchError(
            isTimeout(error) ? "the key set didn't arrive in time" : "the key set was cut off"
        );
    }

    return Buffer.concat(chunks).toString("utf8");
}

/**
 * How long the answer may be kept: `Cache-Control: max-age` less its `Age`, or 0 for `no-store`
 * and `no-cache`. Undefined when it doesn't say.
 */
function maxAgeOf(headers: Headers): number | undefined {
    const directives = (headers.get("cache-control") ?? "")
        .toLowerCase()
        .split(",")
        .map((directive) => directive.trim());
    if (directives.includes("no-store") || directives.includes("no-cache")) {
        return 0;
    }
    const maxAge = directives
        .map((directive) => /^max-age=(\d+)$/.exec(directive)?.[1])
        .find((value) => value !== undefined);
    if (maxAge === undefined) {
        return undefined;
    }
    const age = Number(/^\d+$/.exec(headers.get("age")?.trim() ?? "")?.[0] ?? 0);

    return Math.max(Number(maxAge) - age, 0);
}

/**
 * The RSA signing keys of a key set, by id, of at least MIN_RSA_BITS. Skips the others: a set may
 * hold keys of other kinds. Throws when it isn't a key set, or has no such key.
 */
function parseKeySet(body: string): ReadonlyMap<string, KeyObject> {
    let json: unknown;
    try {
        json = JSON.parse(body);
    } catch {
        throw new KeysFetchError("the key set isn't JSON");
    }
    const keySet = KeySetSchema.safeParse(json);
    if (!keySet.success) {
        throw new KeysFetchError("the key set isn't a JSON Web Key Set");
    }

    const byId = new Map<string, KeyObject>();
    for (const jwk of keySet.data.keys) {
        const { kty, kid, use, alg } = jwk;
        if (
            kty !== "RSA" ||
            typeof kid !== "string" ||
            kid === "" ||
            byId.has(kid) ||
            (use !== undefined && use !== "sig") ||
            (alg !== undefined && alg !== "RS256")
        ) {
            continue;
        }
        const key = importRsaKey(jwk);
        if (key) {
            byId.set(kid, key);
        }
    }
    if (byId.size === 0) {
        throw new KeysFetchError("the key set has no RS256 signing key");
    }

    return byId;
}

/** The public key of an RSA JWK, or null when it isn't one or is too short. */
function importRsaKey(jwk: Record<string, unknown>): KeyObject | null {
    const { n, e } = jwk;
    if (typeof n !== "string" || typeof e !== "string") {
        return null;
    }
    try {
        const key = createPublicKey({ key: { kty: "RSA", n, e }, format: "jwk" });
        const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;

        return key.asymmetricKeyType === "rsa" && bits >= MIN_RSA_BITS ? key : null;
    } catch {
        return null;
    }
}
