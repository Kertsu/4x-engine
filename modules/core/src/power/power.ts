import type { Base } from "../base/base.js";
import { currentBuildingLevels } from "../base/economy.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { marchLosses } from "../march/march.js";
import { reinforcementSurvivors } from "../reinforcement/reinforcement.js";
import { currentResearchLevels } from "../research/research.js";
import { addAmounts } from "../shared/amounts.js";

/** Power is rounded to this many decimals, which hides float noise: 0.1 + 0.2 is 0.3. */
const POWER_DECIMALS = 3;

/** The most power a base can have: up to here a client can tell every two whole numbers apart. */
export const MAX_POWER = Number.MAX_SAFE_INTEGER;

/** The parts of a base that its power comes from. */
export type PowerHolder = Pick<
    Base,
    "id" | "units" | "marches" | "reinforcements" | "buildings" | "research"
>;

/**
 * A base's power: the pack's `power` of every healthy unit it owns, of each built instance of a
 * building at its level and of each research at its level, summed. What is retired counts as
 * everything else. Units in training and wounded ones, healing or not, count for nothing, and
 * neither roles, VIP, grants nor effects change it.
 */
export function powerOf(pack: ContentPack, base: PowerHolder): number {
    const powerByUnitId = new Map(pack.units.map((unit) => [unit.id, unit.power]));
    let power = 0;

    for (const [unitId, count] of Object.entries(healthyUnits(base))) {
        power += count * (powerByUnitId.get(unitId) ?? 0);
    }
    for (const level of [
        ...currentBuildingLevels(pack, base.buildings),
        ...currentResearchLevels(pack, base.research),
    ]) {
        power += level.power;
    }

    return Number(Math.min(power, MAX_POWER).toFixed(POWER_DECIMALS));
}

/** The base with the power it has now, as every save stores it. */
export function withPower(pack: ContentPack, base: Base): Base {
    return { ...base, power: powerOf(pack, base), powerAsOf: base.resourcesAt };
}

/**
 * Every healthy unit the base owns, wherever it is: at home, on a march until it has come home (a
 * rally's too, waiting or walking), and sent to an ally until it is back. Those that fell in a
 * fight are gone from the landing on, not only when the rest comes home.
 */
function healthyUnits({ id, units, marches, reinforcements }: PowerHolder): Army {
    const marching = marches
        .filter((march) => !march.returned)
        .map((march) => addAmounts(march.army, marchLosses(march), -1));
    const reinforcing = reinforcements
        .filter((row) => row.senderBaseId === id && !row.returned)
        .map(reinforcementSurvivors);

    return [...marching, ...reinforcing].reduce((sum, army) => addAmounts(sum, army), units);
}
