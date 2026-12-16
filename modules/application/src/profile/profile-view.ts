import { equippedCosmetic, profileIdentity, type Base, type ContentPack } from "@4x-engine/core";

export type ProfileView = {
    baseId: string;
    name: string;
    avatar: string;
    frame: string | null;
    motto: string | null;
    /** The tag of the base's alliance now; null in none or in one without a tag. */
    allianceTag: string | null;
};

/** Projects public fields only; removals from the pack cannot leave invalid cosmetics equipped. */
export function toProfileView(
    pack: ContentPack,
    { id, profile }: Pick<Base, "id" | "profile">,
    allianceTag: string | null
): ProfileView {
    return {
        baseId: id,
        ...profileIdentity(pack, profile),
        frame: equippedCosmetic(pack, profile, "frame"),
        motto: pack.profile.mottoMaxLength === undefined ? null : profile.motto,
        allianceTag,
    };
}
