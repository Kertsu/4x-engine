import { AllianceErrors, type Alliance, type Repositories } from "@4x-engine/core";

/** The base's alliance, locked. Throws `NOT_IN_ALLIANCE` if it has none. */
export async function lockAllianceOf(
    { alliances }: Pick<Repositories, "alliances">,
    baseId: string
): Promise<Alliance> {
    const allianceId = await alliances.allianceOf(baseId);
    const alliance = allianceId ? await alliances.findByIdForUpdate(allianceId) : null;

    if (!alliance?.members.some((member) => member.baseId === baseId)) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }

    return alliance;
}
