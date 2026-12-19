import { targetOf, unmetRequirements } from "../base/requirements.js";
import { buildSlotRequirements, slotCount } from "../building/building-slots.js";
import type { BuildingDef, Requirement, ResearchDef } from "./content-pack.js";

/** The building and research levels a base could ever have, as `Base` stores them. */
export type ReachableLevels = {
    buildings: Record<string, Array<number>>;
    research: Record<string, number>;
};

/**
 * The highest level every slot of every building and every research could ever reach in a base
 * founded now, by requirements alone: costs, times and queues can always be waited for. A slot at
 * 0 can never be built.
 *
 * Levels only rise and every requirement asks for a level or higher, so an upgrade that can start
 * stays possible until it is made. Making every possible upgrade, in any order, until none is
 * left therefore ends with the same levels, the highest of each.
 */
export function reachableLevels(pack: {
    buildings: ReadonlyArray<BuildingDef>;
    research: ReadonlyArray<ResearchDef>;
}): ReachableLevels {
    const reached: ReachableLevels = {
        buildings: Object.fromEntries(
            pack.buildings.map((building) => [
                building.id,
                Array.from({ length: slotCount(building) }, (_, slot) =>
                    slot === 0 ? building.startingLevel : 0
                ),
            ])
        ),
        research: Object.fromEntries(pack.research.map((research) => [research.id, 0])),
    };

    const raises = new Map<string, () => boolean>();
    const dependents = new Map<string, Set<string>>();
    const dependOn = (key: string, requirements: ReadonlyArray<Requirement>) => {
        for (const requirement of requirements) {
            for (const option of "anyOf" in requirement ? requirement.anyOf : [requirement]) {
                const { kind, id } = targetOf(option);
                const target = `${kind}:${id}`;
                dependents.set(target, (dependents.get(target) ?? new Set()).add(key));
            }
        }
    };
    const canStart = (requirements: Array<Requirement>) =>
        unmetRequirements(reached, requirements).length === 0;

    for (const building of pack.buildings) {
        const key = `building:${building.id}`;
        const levels = reached.buildings[building.id];
        building.levels.forEach((level) => dependOn(key, level.requires));
        building.slots?.forEach((slot) => dependOn(key, slot.requires));
        raises.set(key, () => {
            let raised = false;
            for (let slot = 0; slot < levels.length; slot += 1) {
                while (
                    levels[slot] < building.levels.length &&
                    canStart(
                        levels[slot] === 0
                            ? buildSlotRequirements(building, slot)
                            : building.levels[levels[slot]].requires
                    )
                ) {
                    levels[slot] += 1;
                    raised = true;
                }
            }
            return raised;
        });
    }
    for (const research of pack.research) {
        const key = `research:${research.id}`;
        research.levels.forEach((level) => dependOn(key, level.requires));
        raises.set(key, () => {
            const from = reached.research[research.id];
            while (
                reached.research[research.id] < research.levels.length &&
                canStart(research.levels[reached.research[research.id]].requires)
            ) {
                reached.research[research.id] += 1;
            }
            return reached.research[research.id] > from;
        });
    }

    // Each building or research is raised as far as it goes; when it rose, whatever names it is
    // looked at again, itself too when it does (a count reads every slot). Nothing is looked at
    // again without a rise, so this ends.
    const waiting = new Set(raises.keys());
    for (const key of waiting) {
        waiting.delete(key);
        if (raises.get(key)?.() === true) {
            for (const dependent of dependents.get(key) ?? []) {
                waiting.add(dependent);
            }
        }
    }

    return reached;
}
