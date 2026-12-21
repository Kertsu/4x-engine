import type { Clock } from "@4x-engine/core";

import { IdTokenIdentityProvider } from "./id-token-identity-provider.js";
import { ProviderKeys } from "./provider-keys.js";

/**
 * Where each provider publishes the keys of its ID tokens, and every spelling of their issuer:
 * Google writes it with and without `https://`.
 */
const ID_TOKEN_ISSUERS = {
    google: {
        keysUrl: "https://www.googleapis.com/oauth2/v3/certs",
        issuers: ["https://accounts.google.com", "accounts.google.com"],
    },
    apple: {
        keysUrl: "https://appleid.apple.com/auth/keys",
        issuers: ["https://appleid.apple.com"],
    },
} as const;

/** A provider of ID tokens: Sign in with Google, or Sign in with Apple. */
export type IdTokenProviderName = keyof typeof ID_TOKEN_ISSUERS;

/** A provider of ID tokens, as a server takes it (GOOGLE_CLIENT_IDS, APPLE_CLIENT_IDS). */
export type IdTokenConfig = {
    /** The game's client ids at the provider; at least one. */
    clientIds: ReadonlyArray<string>;
    /** For tests: where the keys are. The provider's own by default. */
    keysUrl?: string;
};

/** Why a provider's keys couldn't be fetched, by the provider's name. For the log. */
export type KeysFetchFailed = (provider: IdTokenProviderName, reason: string) => void;

/**
 * Signing in with the ID token of Sign in with Google (Android, iOS, the web) or Sign in with
 * Apple (iOS, the web), for the game's client ids at that provider.
 */
export function idTokenIdentityProvider(
    name: IdTokenProviderName,
    { clientIds, keysUrl }: IdTokenConfig,
    clock: Clock,
    onKeysFetchFailed?: KeysFetchFailed
): IdTokenIdentityProvider {
    const { issuers, keysUrl: publishedKeys } = ID_TOKEN_ISSUERS[name];
    const keys = new ProviderKeys(
        {
            url: keysUrl ?? publishedKeys,
            onFetchFailed: (reason) => onKeysFetchFailed?.(name, reason),
        },
        clock
    );

    return new IdTokenIdentityProvider({ name, issuers, clientIds, keys }, clock);
}
