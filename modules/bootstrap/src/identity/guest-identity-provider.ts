import { createHash } from "node:crypto";

import { IdentityErrors, type IdentityProvider, type VerifiedIdentity } from "@4x-engine/core";

/** The fewest random bytes a device secret has. Nobody guesses 256 bits. */
export const MIN_GUEST_SECRET_BYTES = 32;

/** Base64url without padding of MIN_GUEST_SECRET_BYTES: 43 characters. */
const MIN_SECRET_LENGTH = Math.ceil((MIN_GUEST_SECRET_BYTES * 8) / 6);

/** 96 bytes. More adds nothing, and a cap keeps the hashing of a huge one off the server. */
const MAX_SECRET_LENGTH = 128;

/**
 * The fewest different byte values in a secret. 32 random bytes have about 30; a secret that
 * repeats a few values wasn't drawn at random, and might be guessed.
 */
const MIN_DISTINCT_BYTES = 16;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * A player who hasn't bound a store account yet: the device makes a random secret once, keeps it,
 * and signs in with it. The server keeps only its SHA-256, as the subject, so the database holds
 * nothing to sign in with.
 */
export class GuestIdentityProvider implements IdentityProvider {
    /**
     * Throws `INVALID_CREDENTIAL` for anything but the canonical base64url, without padding, of
     * MIN_GUEST_SECRET_BYTES to 96 bytes with at least 16 different values. The message never
     * repeats it.
     */
    async verify(credential: unknown): Promise<VerifiedIdentity> {
        if (!isStrongSecret(credential)) {
            throw IdentityErrors.INVALID_CREDENTIAL(
                `a guest credential is the base64url of at least ${MIN_GUEST_SECRET_BYTES} random bytes`
            );
        }

        return {
            provider: "guest",
            subject: createHash("sha256").update(credential).digest("hex"),
        };
    }
}

function isStrongSecret(credential: unknown): credential is string {
    if (
        typeof credential !== "string" ||
        credential.length < MIN_SECRET_LENGTH ||
        credential.length > MAX_SECRET_LENGTH ||
        !BASE64URL.test(credential)
    ) {
        return false;
    }

    const bytes = Buffer.from(credential, "base64url");
    // One secret, one spelling: the unused bits of the last character must be 0.
    return (
        bytes.toString("base64url") === credential &&
        bytes.length >= MIN_GUEST_SECRET_BYTES &&
        new Set(bytes).size >= MIN_DISTINCT_BYTES
    );
}
