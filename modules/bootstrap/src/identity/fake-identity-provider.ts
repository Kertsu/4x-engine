import { IdentityErrors, type IdentityProvider, type VerifiedIdentity } from "@4x-engine/core";
import { z } from "zod";

/** Longest subject a fake credential names. */
const MAX_SUBJECT_LENGTH = 128;

const FakeCredentialSchema = z.strictObject({
    subject: z
        .string()
        .min(1)
        .max(MAX_SUBJECT_LENGTH)
        .regex(/^[\x21-\x7e]+$/),
    email: z.email().optional(),
});

/**
 * Development and tests: the credential `{ subject, email? }` says who the holder is, and is
 * believed. So anybody signs in as anybody: never in production (IDENTITY_FAKE).
 */
export class FakeIdentityProvider implements IdentityProvider {
    /** Throws `INVALID_CREDENTIAL` for anything but `{ subject, email? }`. */
    async verify(credential: unknown): Promise<VerifiedIdentity> {
        const result = FakeCredentialSchema.safeParse(credential);
        if (!result.success) {
            throw IdentityErrors.INVALID_CREDENTIAL("a fake credential is { subject, email? }");
        }

        return { provider: "fake", ...result.data };
    }
}
