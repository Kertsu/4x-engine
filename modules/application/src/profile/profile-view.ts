import {
    equippedCosmetic,
    profileIdentity,
    publicVip,
    type Base,
    type ContentPack,
} from "@4x-engine/core";

export type ProfileView = {
    baseId: string;
    name: string;
    avatar: string;
    frame: string | null;
    motto: string | null;
    /** The tag of the base's alliance now; null in none or in one without a tag. */
    allianceTag: string | null;
    /** The base's VIP level now; absent unless the pack makes it public. */
    vipLevel?: number;
};

/**
 * A base's public profile as its own endpoint gives it. `shielded` isn't in ProfileView: rosters,
 * chat threads and the alliance browser show that one too, and nobody attacks from there.
 */
export type PublicProfileView = ProfileView & {
    /** Whether an attack sent now would find the base shielded; see isShielded. */
    shielded: boolean;
};

/** Projects public fields only; removals from the pack cannot leave invalid cosmetics equipped. */
export function toProfileView(
    pack: ContentPack,
    { id, profile, vipPoints }: Pick<Base, "id" | "profile" | "vipPoints">,
    allianceTag: string | null
): ProfileView {
    return {
        baseId: id,
        ...profileIdentity(pack, profile),
        frame: equippedCosmetic(pack, profile, "frame"),
        motto: pack.profile.mottoMaxLength === undefined ? null : profile.motto,
        allianceTag,
        ...publicVip(pack, { vipPoints }),
    };
}
