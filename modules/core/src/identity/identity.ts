/** Who a provider says the holder of a credential is. */
export type VerifiedIdentity = {
    /** The provider's name, as the registry knows it: "guest". */
    provider: string;
    /** Who the holder is at the provider, the same each time: never a credential itself. */
    subject: string;
    /** What the provider says the holder's email is, if anything. Never stored. */
    email?: string;
};

/** A way to sign in to an account: one subject of one provider. */
export type Identity = {
    provider: string;
    subject: string;
    accountId: string;
    /** When it was linked to the account, or the account created with it. */
    linkedAt: Date;
};

/** What a player may learn about an account that holds an identity they tried to link. */
export type PublicAccountSummary = {
    /** In ISO 8601. */
    createdAt: string;
    bases: ReadonlyArray<{
        world: { id: string; number: number; name: string };
        name: string;
        /** The level of the pack's `profile.levelBuildingId`, or null without one. */
        level: number | null;
    }>;
};
