import { DomainError } from "@4x-engine/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IdTokenIdentityProvider } from "../src/identity/id-token-identity-provider.js";
import { idTokenIdentityProvider } from "../src/identity/id-token-providers.js";
import { ProviderKeys } from "../src/identity/provider-keys.js";
import {
    APPLE_CLIENT_ID,
    APPLE_ISSUER,
    GOOGLE_ANDROID_CLIENT_ID,
    GOOGLE_ISSUER,
    GOOGLE_WEB_CLIENT_ID,
    newSigningKey,
    signToken,
    signWithPublicKeyAsSecret,
    startKeyServer,
    unsignedToken,
    type KeyServer,
    type SigningKey,
} from "./id-token-stub.js";

vi.setConfig({ testTimeout: 30_000 });

const START = new Date("2026-01-01T00:00:00Z");
const START_SECONDS = START.getTime() / 1000;
const SUBJECT = "109876543210987654321";
/** How far the provider's clock and the game's may differ, in seconds. */
const TOLERANCE = 120;

const signingKey = newSigningKey("key-1");
const otherKey = newSigningKey("key-2");

let now: Date;
const clock = { now: () => now };
let keyServer: KeyServer;
let fetchFailures: Array<string>;

beforeEach(async () => {
    now = START;
    fetchFailures = [];
    keyServer = await startKeyServer([signingKey]);
});

afterEach(() => keyServer.close());

/** A server's Google provider for the web and Android client ids, on the stub's keys. */
function google(keysUrl = keyServer.url) {
    return idTokenIdentityProvider(
        "google",
        { clientIds: [GOOGLE_WEB_CLIENT_ID, GOOGLE_ANDROID_CLIENT_ID], keysUrl },
        clock,
        (_provider, reason) => fetchFailures.push(reason)
    );
}

/** Claims of a Google ID token as Android gets one: for the web client, by the Android one. */
function googleClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        iss: GOOGLE_ISSUER,
        aud: GOOGLE_WEB_CLIENT_ID,
        azp: GOOGLE_ANDROID_CLIENT_ID,
        sub: SUBJECT,
        email: "player@example.com",
        name: "A Player",
        iat: START_SECONDS,
        exp: START_SECONDS + 3600,
        ...overrides,
    };
}

const tokenOf = (overrides: Record<string, unknown> = {}, key: SigningKey = signingKey) =>
    signToken(key, googleClaims(overrides));

/** The error `verify` throws, which must be a domain error with this code. */
async function failureOf(
    provider: IdTokenIdentityProvider,
    credential: unknown,
    code: string
): Promise<DomainError> {
    const error: unknown = await provider.verify(credential).then(
        () => null,
        (thrown: unknown) => thrown
    );
    if (!(error instanceof DomainError)) {
        throw new Error(`expected a domain error ${code}, got ${String(error)}`);
    }
    expect(error.code).toBe(code);

    return error;
}

const refused = (provider: IdTokenIdentityProvider, credential: unknown) =>
    failureOf(provider, credential, "INVALID_CREDENTIAL");

const unavailable = (provider: IdTokenIdentityProvider, credential: unknown) =>
    failureOf(provider, credential, "IDENTITY_PROVIDER_UNAVAILABLE");

describe("a Google ID token", () => {
    it("signs in as its sub, and takes nothing else from it", async () => {
        await expect(google().verify(tokenOf())).resolves.toEqual({
            provider: "google",
            subject: SUBJECT,
        });
    });

    it("may spell its issuer without https://", async () => {
        await expect(google().verify(tokenOf({ iss: "accounts.google.com" }))).resolves.toEqual({
            provider: "google",
            subject: SUBJECT,
        });
    });

    it("may be for one client id without azp, as on iOS and the web", async () => {
        const token = tokenOf({ aud: GOOGLE_ANDROID_CLIENT_ID, azp: undefined });

        await expect(google().verify(token)).resolves.toMatchObject({ subject: SUBJECT });
    });

    it("is refused when signed by a key that isn't the provider's", async () => {
        const forged = signToken({ ...otherKey, kid: signingKey.kid }, googleClaims());

        await refused(google(), forged);
    });

    it("is refused when its signature was changed", async () => {
        const [header, claims, signature] = tokenOf().split(".");
        const flipped = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;

        await refused(google(), `${header}.${claims}.${flipped}`);
    });

    it("is refused when its claims were changed after signing", async () => {
        const [header, , signature] = tokenOf().split(".");
        const claims = Buffer.from(JSON.stringify(googleClaims({ sub: "someone-else" })));

        await refused(google(), `${header}.${claims.toString("base64url")}.${signature}`);
    });

    it("is refused unsigned, with alg none", async () => {
        await refused(google(), unsignedToken(signingKey.kid, googleClaims()));
        expect(keyServer.requests).toHaveLength(0);
    });

    it("is refused as HS256 signed with the provider's public key", async () => {
        await refused(google(), signWithPublicKeyAsSecret(signingKey, googleClaims()));
    });

    it("is refused with an algorithm other than RS256, even with a valid RS256 signature", async () => {
        await refused(google(), signToken(signingKey, googleClaims(), { alg: "RS512" }));
        await refused(google(), signToken(signingKey, googleClaims(), { alg: "PS256" }));
    });

    it("is refused without a key id", async () => {
        await refused(google(), signToken(signingKey, googleClaims(), { kid: undefined }));
    });

    it("is refused from another issuer", async () => {
        for (const iss of [
            APPLE_ISSUER,
            "https://accounts.google.com/",
            "https://accounts.google.com.example",
            "http://accounts.google.com",
            undefined,
        ]) {
            await refused(google(), tokenOf({ iss }));
        }
    });

    it("is refused for another app", async () => {
        await refused(google(), tokenOf({ aud: "999-other.apps.googleusercontent.com" }));
        await refused(google(), tokenOf({ aud: undefined }));
        await refused(google(), tokenOf({ aud: [] }));
        await refused(google(), tokenOf({ aud: 1234 }));
    });

    it("is refused when one of its audiences isn't the game's", async () => {
        const aud = [GOOGLE_WEB_CLIENT_ID, "999-other.apps.googleusercontent.com"];

        await refused(google(), tokenOf({ aud }));
    });

    it("with several audiences, all the game's, needs an azp of the game's", async () => {
        const aud = [GOOGLE_WEB_CLIENT_ID, GOOGLE_ANDROID_CLIENT_ID];

        await expect(google().verify(tokenOf({ aud }))).resolves.toMatchObject({
            subject: SUBJECT,
        });
        await refused(google(), tokenOf({ aud, azp: undefined }));
    });

    it("is refused when authorized for another app", async () => {
        await refused(google(), tokenOf({ azp: "999-other.apps.googleusercontent.com" }));
        await refused(google(), tokenOf({ azp: 1234 }));
    });

    it("works until its exp, plus the tolerance, by the game's clock", async () => {
        const exp = START_SECONDS + 3600;
        const token = tokenOf({ exp });

        now = new Date((exp + TOLERANCE - 1) * 1000);
        await expect(google().verify(token)).resolves.toMatchObject({ subject: SUBJECT });

        now = new Date((exp + TOLERANCE) * 1000);
        await refused(google(), token);
    });

    it("is refused without an exp, or with one that isn't a number", async () => {
        await refused(google(), tokenOf({ exp: undefined }));
        await refused(google(), tokenOf({ exp: String(START_SECONDS + 3600) }));
    });

    it("issued in the future counts within the tolerance only", async () => {
        await expect(
            google().verify(tokenOf({ iat: START_SECONDS + TOLERANCE }))
        ).resolves.toMatchObject({
            subject: SUBJECT,
        });

        await refused(google(), tokenOf({ iat: START_SECONDS + TOLERANCE + 1 }));
    });

    it("is refused without an iat", async () => {
        await refused(google(), tokenOf({ iat: undefined }));
    });

    it("is refused before its nbf, past the tolerance", async () => {
        await refused(google(), tokenOf({ nbf: START_SECONDS + TOLERANCE + 1 }));
    });

    it("is refused when its sub isn't a text that names somebody", async () => {
        for (const sub of [undefined, "", 1234, "x".repeat(256)]) {
            await refused(google(), tokenOf({ sub }));
        }
    });

    it("is refused when it isn't a token at all", async () => {
        for (const credential of [
            undefined,
            null,
            42,
            { idToken: tokenOf() },
            "",
            "not.a.token",
            `${tokenOf()}.extra`,
            "x".repeat(9000),
        ]) {
            await refused(google(), credential);
        }
        expect(keyServer.requests).toHaveLength(0);
    });

    it("never repeats any of itself in an error", async () => {
        const token = tokenOf({ aud: "999-other.apps.googleusercontent.com" });
        const errors = [
            await refused(google(), token),
            await refused(google(), signToken(otherKey, googleClaims(), { kid: signingKey.kid })),
            await refused(google(), tokenOf({ exp: START_SECONDS - 3600 })),
        ];

        for (const error of errors) {
            const { code, message, details, cause } = error;
            const shown = JSON.stringify({ code, message, details, cause });
            for (const secret of [...token.split("."), "player@example.com", "A Player", SUBJECT]) {
                expect(shown).not.toContain(secret);
            }
            expect(error.cause).toBeUndefined();
            expect(error.details).toEqual({});
        }
    });
});

const apple = () =>
    idTokenIdentityProvider(
        "apple",
        { clientIds: [APPLE_CLIENT_ID], keysUrl: keyServer.url },
        clock
    );
const appleClaims = (overrides: Record<string, unknown> = {}) => ({
    iss: APPLE_ISSUER,
    aud: APPLE_CLIENT_ID,
    sub: "001234.abcdef0123456789abcdef0123456789.0123",
    iat: START_SECONDS,
    exp: START_SECONDS + 600,
    email: "relay@privaterelay.appleid.com",
    ...overrides,
});

describe("an Apple identity token", () => {
    it("signs in as its sub", async () => {
        await expect(apple().verify(signToken(signingKey, appleClaims()))).resolves.toEqual({
            provider: "apple",
            subject: "001234.abcdef0123456789abcdef0123456789.0123",
        });
    });

    it("is refused from Google, or for another app", async () => {
        await refused(apple(), signToken(signingKey, appleClaims({ iss: GOOGLE_ISSUER })));
        await refused(apple(), signToken(signingKey, appleClaims({ iss: "appleid.apple.com" })));
        await refused(apple(), signToken(signingKey, appleClaims({ aud: "com.example.other" })));
        await refused(google(), signToken(signingKey, appleClaims()));
    });
});

describe("the provider's keys", () => {
    it("are fetched once, and kept as long as the answer's max-age says", async () => {
        keyServer.answerWith(() => ({ headers: { "cache-control": "public, max-age=600" } }));
        const provider = google();

        await provider.verify(tokenOf());
        now = new Date(START.getTime() + 599_000);
        await provider.verify(tokenOf());
        expect(keyServer.requests).toHaveLength(1);

        now = new Date(START.getTime() + 600_000);
        await provider.verify(tokenOf());
        expect(keyServer.requests).toHaveLength(2);
    });

    it("are kept for max-age less the answer's Age", async () => {
        keyServer.answerWith(() => ({ headers: { "cache-control": "max-age=600", age: "500" } }));
        const provider = google();

        await provider.verify(tokenOf());
        now = new Date(START.getTime() + 99_000);
        await provider.verify(tokenOf());
        expect(keyServer.requests).toHaveLength(1);

        now = new Date(START.getTime() + 100_000);
        await provider.verify(tokenOf());
        expect(keyServer.requests).toHaveLength(2);
    });

    it("are kept an hour when the answer doesn't say", async () => {
        keyServer.answerWith(() => ({ headers: { "cache-control": "" } }));
        const provider = google();

        await provider.verify(tokenOf());
        now = new Date(START.getTime() + 3_599_000);
        await provider.verify(tokenOf());
        expect(keyServer.requests).toHaveLength(1);

        now = new Date(START.getTime() + 3_600_000);
        await provider.verify(tokenOf({ exp: START_SECONDS + 7200 }));
        expect(keyServer.requests).toHaveLength(2);
    });

    it("are kept a minute at least, and a day at most", async () => {
        keyServer.answerWith(() => ({ headers: { "cache-control": "no-store" } }));
        const provider = google();
        await provider.verify(tokenOf());
        now = new Date(START.getTime() + 59_000);
        await provider.verify(tokenOf());
        expect(keyServer.requests).toHaveLength(1);
        now = new Date(START.getTime() + 60_000);
        await provider.verify(tokenOf());
        expect(keyServer.requests).toHaveLength(2);

        keyServer.answerWith(() => ({ headers: { "cache-control": "max-age=864000" } }));
        const later = google();
        const dayLong = { exp: START_SECONDS + 3 * 86_400 };
        await later.verify(tokenOf(dayLong));
        expect(keyServer.requests).toHaveLength(3);
        now = new Date(START.getTime() + 60_000 + 86_399_000);
        await later.verify(tokenOf(dayLong));
        expect(keyServer.requests).toHaveLength(3);
        now = new Date(START.getTime() + 60_000 + 86_400_000);
        await later.verify(tokenOf(dayLong));
        expect(keyServer.requests).toHaveLength(4);
    });

    it("are fetched again for a key id they don't have, as after the provider added a key", async () => {
        const provider = google();
        await provider.verify(tokenOf());
        keyServer.serve([signingKey, otherKey]);

        now = new Date(START.getTime() + 60_000);
        await expect(provider.verify(tokenOf({}, otherKey))).resolves.toMatchObject({
            subject: SUBJECT,
        });
        expect(keyServer.requests).toHaveLength(2);
    });

    it("are fetched at most once a minute for key ids nobody has, however many tokens name them", async () => {
        const provider = google();
        await provider.verify(tokenOf());

        for (let attempt = 0; attempt < 20; attempt++) {
            const stranger = newSigningKey(`made-up-${attempt}`, 2048);
            now = new Date(START.getTime() + 60_000 + attempt * 1000);
            await refused(provider, tokenOf({}, stranger));
        }
        expect(keyServer.requests).toHaveLength(2);

        now = new Date(START.getTime() + 120_000);
        await refused(provider, tokenOf({}, newSigningKey("made-up-again")));
        expect(keyServer.requests).toHaveLength(3);
    });

    it("are fetched for a new key at once after the clock went back", async () => {
        now = new Date(START.getTime() + 600_000);
        const provider = google();
        await provider.verify(tokenOf());
        keyServer.serve([signingKey, otherKey]);

        now = START;
        await expect(provider.verify(tokenOf({}, otherKey))).resolves.toMatchObject({
            subject: SUBJECT,
        });
        expect(keyServer.requests).toHaveLength(2);
    });

    it("are fetched once for many sign-ins that wait for them at the same time", async () => {
        const provider = google();
        keyServer.hold();

        const verifying = Array.from({ length: 10 }, () => provider.verify(tokenOf()));
        await keyServer.requested(1);
        keyServer.release();

        const identities = await Promise.all(verifying);
        expect(identities.every(({ subject }) => subject === SUBJECT)).toBe(true);
        expect(keyServer.requests).toHaveLength(1);
    });

    it("answer 'try again later' while they can't be fetched, and once a minute fetch again", async () => {
        keyServer.answerWith(() => ({ status: 503 }));
        const provider = google();

        await unavailable(provider, tokenOf());
        now = new Date(START.getTime() + 59_000);
        await unavailable(provider, tokenOf());
        expect(keyServer.requests).toHaveLength(1);
        expect(fetchFailures).toEqual(["the key set answered HTTP 503"]);

        keyServer.answerWith(null);
        now = new Date(START.getTime() + 60_000);
        await expect(provider.verify(tokenOf())).resolves.toMatchObject({ subject: SUBJECT });
        expect(keyServer.requests).toHaveLength(2);
    });

    it("that expired are used for a day longer while new ones can't be fetched", async () => {
        const provider = google();
        await provider.verify(tokenOf());
        keyServer.answerWith(() => ({ status: 500 }));
        const lateToken = tokenOf({ iat: START_SECONDS + 3600, exp: START_SECONDS + 3 * 86_400 });

        now = new Date(START.getTime() + 3_600_000);
        await expect(provider.verify(lateToken)).resolves.toMatchObject({ subject: SUBJECT });
        expect(keyServer.requests).toHaveLength(2);

        // A key they don't have may be a new one: the player tries again later.
        await unavailable(provider, tokenOf({ exp: START_SECONDS + 7200 }, otherKey));

        now = new Date(START.getTime() + 3_600_000 + 86_400_000 - 1000);
        await expect(provider.verify(lateToken)).resolves.toMatchObject({ subject: SUBJECT });
        now = new Date(START.getTime() + 3_600_000 + 86_400_000);
        await unavailable(provider, lateToken);
    });

    it("can't keep a sign-in waiting past the time limit", async () => {
        keyServer.answerWith(() => ({ hang: true }));
        const keys = new ProviderKeys(
            {
                url: keyServer.url,
                timeoutMs: 200,
                onFetchFailed: (reason) => fetchFailures.push(reason),
            },
            clock
        );
        const provider = new IdTokenIdentityProvider(
            {
                name: "google",
                issuers: [GOOGLE_ISSUER],
                clientIds: [GOOGLE_WEB_CLIENT_ID, GOOGLE_ANDROID_CLIENT_ID],
                keys,
            },
            clock
        );

        await unavailable(provider, tokenOf());
        expect(fetchFailures).toEqual(["the key set didn't arrive in time"]);
    });

    it("are refused larger than 64 KiB, with or without a Content-Length", async () => {
        const padding = " ".repeat(70 * 1024);
        const body = JSON.stringify({ keys: [] }) + padding;
        const size = String(Buffer.byteLength(body));
        keyServer.answerWith(() => ({ body, headers: { "content-length": size } }));
        await unavailable(google(), tokenOf());

        keyServer.answerWith(() => ({ body, headers: { "transfer-encoding": "chunked" } }));
        await unavailable(google(), tokenOf());

        expect(fetchFailures).toEqual(["the key set is too large", "the key set is too large"]);
    });

    it("are never fetched from where a redirect points", async () => {
        const elsewhere = await startKeyServer([otherKey]);
        try {
            keyServer.answerWith(() => ({ status: 302, headers: { location: elsewhere.url } }));

            await unavailable(google(), tokenOf({}, otherKey));
            expect(elsewhere.requests).toHaveLength(0);
            expect(fetchFailures).toEqual(["the key set is unreachable"]);
        } finally {
            await elsewhere.close();
        }
    });

    it("are refused when they aren't RS256 signing keys of 2048 bits or more", async () => {
        const short = newSigningKey("key-1", 1024);
        keyServer.serve([short]);
        await unavailable(google(), signToken(short, googleClaims()));

        keyServer.answerWith(() => ({ body: "not json" }));
        await unavailable(google(), tokenOf());

        keyServer.answerWith(() => ({ body: JSON.stringify({ keys: "none" }) }));
        await unavailable(google(), tokenOf());

        expect(fetchFailures).toEqual([
            "the key set has no RS256 signing key",
            "the key set isn't JSON",
            "the key set isn't a JSON Web Key Set",
        ]);
    });

    it("skip keys of other kinds, and keys for encryption", async () => {
        const encryption = newSigningKey("key-1");
        keyServer.answerWith(() => ({
            body: JSON.stringify({
                keys: [
                    { kty: "EC", kid: "ec-key", crv: "P-256", x: "x", y: "y" },
                    { ...encryption.publicKey.export({ format: "jwk" }), kid: "key-1", use: "enc" },
                    { ...otherKey.publicKey.export({ format: "jwk" }), kid: "key-2" },
                ],
            }),
        }));

        await refused(google(), signToken(encryption, googleClaims()));
        await expect(google().verify(tokenOf({}, otherKey))).resolves.toMatchObject({
            subject: SUBJECT,
        });
    });

    it("aren't fetched for a token that can't be valid anyway", async () => {
        await refused(google(), tokenOf({ aud: "999-other.apps.googleusercontent.com" }));
        await refused(google(), tokenOf({ exp: START_SECONDS - 3600 }));
        await refused(google(), tokenOf({ iss: APPLE_ISSUER }));

        expect(keyServer.requests).toHaveLength(0);
    });
});
