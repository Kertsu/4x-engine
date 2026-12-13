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
    requirements: Array<Requirement>
) {
    const [unmet] = unmetRequirements(colony, requirements);
    if (unmet) {
        const [kind, id] =
            "buildingId" in unmet ? ["building", unmet.buildingId] : ["research", unmet.researchId];
        throw ColonyErrors.PREREQUISITE_NOT_MET(`requires ${kind} ${id} level ${unmet.level}`);
    }
}

/** The requirements in `requirements` whose building or research level isn't reached yet. */
export function unmetRequirements(
    colony: Pick<Colony, "buildings" | "research">,
    requirements: Array<Requirement>
): Array<Requirement> {
    return requirements.filter((requirement) =>
        "buildingId" in requirement
            ? (colony.buildings[requirement.buildingId] ?? 0) < requirement.level
            : (colony.research[requirement.researchId] ?? 0) < requirement.level
    );
}
