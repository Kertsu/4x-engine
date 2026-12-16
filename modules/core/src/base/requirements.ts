import { BaseErrors } from "./base-errors.js";
import type { Base } from "./base.js";

export type Requirement =
    | { buildingId: string; level: number }
    | { researchId: string; level: number };

/**
 * Throws `PREREQUISITE_NOT_MET` unless every settled building or research level in `requirements`
 * is reached.
 */
export function requireLevels(
    base: Pick<Base, "buildings" | "research">,
    requirements: Array<Requirement>
) {
    const [unmet] = unmetRequirements(base, requirements);
    if (unmet) {
        const [kind, id] =
            "buildingId" in unmet ? ["building", unmet.buildingId] : ["research", unmet.researchId];
        throw BaseErrors.PREREQUISITE_NOT_MET(`requires ${kind} ${id} level ${unmet.level}`);
    }
}

/** The requirements in `requirements` whose building or research level isn't reached yet. */
export function unmetRequirements(
    base: Pick<Base, "buildings" | "research">,
    requirements: Array<Requirement>
): Array<Requirement> {
    return requirements.filter((requirement) =>
        "buildingId" in requirement
            ? (base.buildings[requirement.buildingId] ?? 0) < requirement.level
            : (base.research[requirement.researchId] ?? 0) < requirement.level
    );
}
