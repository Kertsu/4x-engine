import type { LevelRequirement, Requirement } from "../content/content-pack.js";
import { BaseErrors } from "./base-errors.js";
import type { Base } from "./base.js";

/** The building or research whose level `requirement` asks for. */
export function targetOf(requirement: LevelRequirement): {
    kind: "building" | "research";
    id: string;
} {
    return "buildingId" in requirement
        ? { kind: "building", id: requirement.buildingId }
        : { kind: "research", id: requirement.researchId };
}

/**
 * Throws `PREREQUISITE_NOT_MET` unless the base meets every entry in `requirements` with its
 * settled building and research levels. Any one instance of a building can meet an entry.
 */
export function requireLevels(
    base: Pick<Base, "buildings" | "research">,
    requirements: Array<Requirement>
) {
    const [unmet] = unmetRequirements(base, requirements);
    if (unmet) {
        throw BaseErrors.PREREQUISITE_NOT_MET(`requires ${describe(unmet)}`);
    }
}

/** The entries in `requirements` the base doesn't meet yet; an unmet `anyOf` is kept whole. */
export function unmetRequirements(
    base: Pick<Base, "buildings" | "research">,
    requirements: Array<Requirement>
): Array<Requirement> {
    return requirements.filter((requirement) => !isMet(base, requirement));
}

function isMet(base: Pick<Base, "buildings" | "research">, requirement: Requirement): boolean {
    if ("anyOf" in requirement) {
        return requirement.anyOf.some((option) => isMet(base, option));
    }

    const { kind, id } = targetOf(requirement);
    const levels = kind === "building" ? (base.buildings[id] ?? []) : [base.research[id] ?? 0];

    return levels.some((level) => level >= requirement.level);
}

function describe(requirement: Requirement): string {
    if ("anyOf" in requirement) {
        return requirement.anyOf.map(describe).join(" or ");
    }

    const { kind, id } = targetOf(requirement);

    return `${kind} ${id} level ${requirement.level}`;
}
