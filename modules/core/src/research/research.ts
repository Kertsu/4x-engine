import type { CombatModifier } from "../combat/combat.js";
import type { ContentPack, ResearchLevel } from "../content/content-pack.js";

/** The current level of every finished research, like currentBuildingLevels for buildings. */
export function currentResearchLevels(
    pack: ContentPack,
    research: Record<string, number>
): Array<ResearchLevel> {
    return pack.research.flatMap((definition) => {
        const level = research[definition.id] ?? 0;
        return level === 0 ? [] : [definition.levels[level - 1]];
    });
}

/** The attacker modifiers of the colony's finished research, current levels only. */
export function researchModifiers(
    pack: ContentPack,
    research: Record<string, number>
): Array<CombatModifier> {
    return currentResearchLevels(pack, research).flatMap((level) => level.modifiers);
}
