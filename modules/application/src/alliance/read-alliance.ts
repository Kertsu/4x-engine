import type { Alliance, ContentPack, Repositories } from "@4x-engine/core";

import { toProfileView } from "../profile/profile-view.js";
import { toAllianceView, type AllianceView } from "./alliance-view.js";

/** The alliance as a client sees it, with its members' profiles as they are now. */
export async function readAlliance(
    pack: ContentPack,
    { bases }: Pick<Repositories, "bases">,
    alliance: Alliance
): Promise<AllianceView> {
    const rows = await bases.profilesByIds(alliance.members.map(({ baseId }) => baseId));

    return toAllianceView(
        alliance,
        new Map(rows.map((base) => [base.id, toProfileView(pack, base, alliance.tag)]))
    );
}
