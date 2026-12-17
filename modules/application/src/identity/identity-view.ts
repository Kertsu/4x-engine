import type { Identity } from "@4x-engine/core";

/** One way the player signs in: the provider, and since when. Never its subject. */
export type IdentityView = { provider: string; linkedAt: string };

export function toIdentityViews(identities: ReadonlyArray<Identity>): Array<IdentityView> {
    return identities.map(({ provider, linkedAt }) => ({
        provider,
        linkedAt: linkedAt.toISOString(),
    }));
}
