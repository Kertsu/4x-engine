import { ColonyErrors } from "./colony-errors.js";
import type { Colony } from "./colony.js";

export type Requirement =
    | { buildingId: string; level: number }
    | { researchId: string; level: number };

/**
 * Throws `PREREQUISITE_NOT_MET` unless every settled building or research level in `requirements`
 * is reached.
 */
export function requireLevels(
    colony: Pick<Colony, "buildings" | "research">,
    requirements: Requirement[]
) {
    for (const requirement of requirements) {
        const [kind, id, currentLevel] =
            "buildingId" in requirement
                ? ["building", requirement.buildingId, colony.buildings[requirement.buildingId]]
                : ["research", requirement.researchId, colony.research[requirement.researchId]];

        if ((currentLevel ?? 0) < requirement.level) {
            throw ColonyErrors.PREREQUISITE_NOT_MET(
                `requires ${kind} ${id} level ${requirement.level}`
            );
        }
    }
}
