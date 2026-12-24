import type { Alliance, ContentPack, Repositories } from "@4x-engine/core";

import { toProfileView } from "../profile/profile-view.js";
import { toAllianceView, type AllianceView } from "./alliance-view.js";

/** The alliance as a client sees it, with its members' profiles and power as they are now. */
export async function readAlliance(
    pack: ContentPack,
    { bases }: Pick<Repositories, "bases">,
    alliance: Alliance
): Promise<AllianceView> {
    const { profiles, power } = await bases.rosterByIds(
        alliance.members.map(({ baseId }) => baseId)
    );

    return toAllianceView(
        alliance,
        power,
        new Map(profiles.map((base) => [base.id, toProfileView(pack, base, alliance.tag)]))
    );
}
