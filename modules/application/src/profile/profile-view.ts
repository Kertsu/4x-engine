import { profileUnlocks, type Colony, type ContentPack } from "@4x-engine/core";

export type ProfileView = {
    colonyId: string;
    name: string;
    avatar: string;
    frame: string | null;
    motto: string | null;
};

/** Projects public fields only; removals from the pack cannot leave invalid cosmetics equipped. */
export function toProfileView(
    pack: ContentPack,
    { id, profile }: Pick<Colony, "id" | "profile">
): ProfileView {
    const available = profileUnlocks(pack, profile);
    const defaultAvatar = pack.profile.avatars.find((entry) => entry.default)!.id;
    return {
        colonyId: id,
        name: profile.name,
        avatar:
            profile.avatar !== null && available.avatars.includes(profile.avatar)
                ? profile.avatar
                : defaultAvatar,
        frame:
            profile.frame !== null && available.frames.includes(profile.frame)
                ? profile.frame
                : null,
        motto: pack.profile.mottoMaxLength === undefined ? null : profile.motto,
    };
}
