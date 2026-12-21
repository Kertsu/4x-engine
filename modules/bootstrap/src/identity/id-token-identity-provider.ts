import {
    type DomainError,
    IdentityErrors,
    MS_PER_SECOND,
    type Clock,
    type IdentityProvider,
    type VerifiedIdentity,
} from "@4x-engine/core";
import { decodeJwt, decodeProtectedHeader, jwtVerify, type JWTPayload } from "jose";

import type { ProviderKeys } from "./provider-keys.js";

/** The one algorithm Google and Apple sign ID tokens with. A token doesn't choose its own. */
const ALGORITHM = "RS256";

/**
 * How far the provider's clock and the server's may differ: a token counts as unexpired that long
 * after its `exp`, and as issued that long before its `iat`.
 */
const ID_TOKEN_CLOCK_TOLERANCE_SECONDS = 120;

/** Far longer than an ID token: Google's and Apple's have about 1 KiB. */
const MAX_TOKEN_LENGTH = 8 * 1024;

/** Longest subject: Google's are at most 255 characters. */
const MAX_SUBJECT_LENGTH = 255;

/** The claims every ID token must have. */
const REQUIRED_CLAIMS = ["iss", "aud", "exp", "iat", "sub"];

/** Who issues a provider's ID tokens, for which apps, and with which keys. */
export type IdTokenProviderOptions = {
    /** The provider's name, as the server registers it: "google". */
    name: string;
    /** Every spelling of the `iss` the provider signs, exactly. */
    issuers: ReadonlyArray<string>;
    /** The game's client ids at the provider: an ID token must be for one of them. */
    clientIds: ReadonlyArray<string>;
    keys: ProviderKeys;
};

/**
 * Signing in with an OpenID Connect ID token of a provider such as Google or Apple: a JWT that the
 * provider signed with one of its keys (RS256 only), issued by it, for one of the game's client
 * ids, and not expired. The subject is its `sub`, which the provider never changes for the same
 * person and app developer. Nothing else is taken from it: no email, no name.
 */
export class IdTokenIdentityProvider implements IdentityProvider {
    constructor(
        private readonly options: IdTokenProviderOptions,
        private readonly clock: Clock
    ) {}

    /**
     * Throws `INVALID_CREDENTIAL` for anything but such a token, and
     * `IDENTITY_PROVIDER_UNAVAILABLE` when the provider's keys can't be fetched to check it. No
     * message repeats any of the token.
     */
    async verify(credential: unknown): Promise<VerifiedIdentity> {
        if (typeof credential !== "string" || credential.length > MAX_TOKEN_LENGTH) {
            throw invalid("the credential is an ID token");
        }
        const now = this.clock.now();

        // Before the keys: a token that can't be valid never makes the server fetch them.
        const keyId = this.keyIdOf(credential);
        this.requireValidClaims(decodeClaims(credential), now);

        const key = await this.options.keys.get(keyId);
        let payload: JWTPayload;
        try {
            ({ payload } = await jwtVerify(credential, key, {
                algorithms: [ALGORITHM],
                issuer: [...this.options.issuers],
                audience: [...this.options.clientIds],
                requiredClaims: REQUIRED_CLAIMS,
                clockTolerance: ID_TOKEN_CLOCK_TOLERANCE_SECONDS,
                currentDate: now,
            }));
        } catch {
            // jose's errors carry the token's claims: none of them goes on.
            throw invalid("the ID token's signature or claims are wrong");
        }
        const subject = this.requireValidClaims(payload, now);

        return { provider: this.options.name, subject };
    }

    /** The `kid` of a token whose header names RS256. Throws `INVALID_CREDENTIAL` otherwise. */
    private keyIdOf(token: string): string {
        let header: ReturnType<typeof decodeProtectedHeader>;
        try {
            header = decodeProtectedHeader(token);
        } catch {
            throw invalid("the credential isn't an ID token");
        }
        if (header.alg !== ALGORITHM || typeof header.kid !== "string" || header.kid === "") {
            throw invalid(`an ID token is signed with ${ALGORITHM} by a key the provider names`);
        }

        return header.kid;
    }

    /**
     * The subject of claims that are the provider's, for this game, and current by the game's
     * clock within ID_TOKEN_CLOCK_TOLERANCE_SECONDS. Every audience must be one of the game's
     * client ids, and so must `azp`, which a token with more than one audience must have. Throws
     * `INVALID_CREDENTIAL` otherwise.
     */
    private requireValidClaims(claims: JWTPayload, now: Date): string {
        const { iss, aud, azp, exp, iat, nbf, sub } = claims;
        const { issuers, clientIds } = this.options;
        if (typeof iss !== "string" || !issuers.includes(iss)) {
            throw invalid("the ID token isn't from this provider");
        }

        const audiences = typeof aud === "string" ? [aud] : aud;
        if (
            !Array.isArray(audiences) ||
            audiences.length === 0 ||
            !audiences.every((audience) => clientIds.includes(audience)) ||
            (azp !== undefined && (typeof azp !== "string" || !clientIds.includes(azp))) ||
            (audiences.length > 1 && azp === undefined)
        ) {
            throw invalid("the ID token isn't for this game");
        }

        const seconds = Math.floor(now.getTime() / MS_PER_SECOND);
        const tolerance = ID_TOKEN_CLOCK_TOLERANCE_SECONDS;
        if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= seconds - tolerance) {
            throw invalid("the ID token has expired");
        }
        if (
            typeof iat !== "number" ||
            !Number.isFinite(iat) ||
            iat > seconds + tolerance ||
            (nbf !== undefined && (typeof nbf !== "number" || nbf > seconds + tolerance))
        ) {
            throw invalid("the ID token isn't valid yet");
        }

        if (typeof sub !== "string" || sub === "" || sub.length > MAX_SUBJECT_LENGTH) {
            throw invalid("the ID token names nobody");
        }

        return sub;
    }
}

/** The token's claims, unchecked. Throws `INVALID_CREDENTIAL` for a token without. */
function decodeClaims(token: string): JWTPayload {
    try {
        return decodeJwt(token);
    } catch {
        throw invalid("the credential isn't an ID token");
    }
}

function invalid(message: string): DomainError {
    return IdentityErrors.INVALID_CREDENTIAL(message);
}
