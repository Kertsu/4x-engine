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
