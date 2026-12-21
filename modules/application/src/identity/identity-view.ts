import type {
    Base,
    ContentPack,
    Identity,
    PublicAccountSummary,
    Repositories,
    World,
} from "@4x-engine/core";

/** One way the player signs in: the provider, and since when. Never its subject. */
export type IdentityView = { provider: string; linkedAt: string };

/** The account's identities, after a link or an unlink: as they are now. */
export type IdentitiesView = { identities: Array<IdentityView> };

export function toIdentityViews(identities: ReadonlyArray<Identity>): Array<IdentityView> {
    return identities.map(({ provider, linkedAt }) => ({
        provider,
        linkedAt: linkedAt.toISOString(),
    }));
}

/**
 * What a player who holds one of the account's identities may learn of it: when it was created,
 * and each base's world, name and level, which other players see in game. No id of the account
 * or a base, no email, and nothing of its other identities.
 */
export async function publicSummaryOf(
    pack: ContentPack,
    { accounts, bases }: Pick<Repositories, "accounts" | "bases">,
    accountId: string
): Promise<PublicAccountSummary> {
    const account = await accounts.findById(accountId);
    if (!account) {
        throw new Error("an identity refers to an account that doesn't exist");
    }

    return {
        createdAt: account.createdAt.toISOString(),
        bases: (await bases.listByAccount(accountId)).map(({ base, world }) => ({
            world: worldOf(world),
            name: base.profile.name,
            level: levelOf(pack, base),
        })),
    };
}

function worldOf({ id, number, name }: World) {
    return { id, number, name };
}

/** The highest level of the pack's level building among the base's copies of it, as saved. */
function levelOf(pack: ContentPack, { buildings }: Pick<Base, "buildings">): number | null {
    const { levelBuildingId } = pack.profile;
    if (levelBuildingId === undefined) {
        return null;
    }

    return Math.max(0, ...(buildings[levelBuildingId] ?? []));
}
