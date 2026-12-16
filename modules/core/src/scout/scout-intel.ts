import { mapValues } from "es-toolkit";

import type { Colony } from "../colony/colony.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { garrison } from "../garrison/garrison.js";
import { marchSlotsUsed } from "../march/march.js";
import { stationedGarrisons } from "../reinforcement/reinforcement.js";
import { addAmounts, isEmpty, type Amounts } from "../shared/amounts.js";
import { withBonus } from "../shared/percent.js";

const GARRISON_RANGE_PERCENT = 25;
const MAX_SCOUT_DETAIL = 3;

type GarrisonBreakdown = { own: Army; allies: Record<string, Army> };
type GarrisonRanges = Record<string, { min: number; max: number }>;

export type ScoutIntel = { resources: Amounts; hasGarrison: boolean } & (
    | { level: 0 }
    | { level: 1; garrison: GarrisonRanges }
    | { level: 2; garrison: GarrisonBreakdown }
    | {
          level: typeof MAX_SCOUT_DETAIL;
          garrison: GarrisonBreakdown;
          buildings: Colony["buildings"];
          research: Colony["research"];
          marchesOut: number;
      }
);

export function scoutIntel(
    pack: ContentPack,
    target: Colony,
    at: Date,
    scoutDetail: number,
    antiScout: number
): ScoutIntel {
    const level = Math.max(0, Math.min(MAX_SCOUT_DETAIL, scoutDetail - antiScout));
    const own = garrison(pack, target, at);
    const allies = stationedGarrisons(target, at);
    const commonIntel = {
        resources: { ...target.resources },
        hasGarrison: !isEmpty(own) || allies.length > 0,
    };

    if (level === 0) {
        return { ...commonIntel, level };
    }
    if (level === 1) {
        const combined = allies.reduce((army, ally) => addAmounts(army, ally.army), own);
        return {
            ...commonIntel,
            level,
            garrison: mapValues(combined, (count) => ({
                min: Math.floor(withBonus(count, -GARRISON_RANGE_PERCENT)),
                max: Math.ceil(withBonus(count, GARRISON_RANGE_PERCENT)),
            })),
        };
    }

    const breakdown = {
        own,
        allies: Object.fromEntries(allies.map(({ row, army }) => [row.senderColonyId, army])),
    };
    if (level === 2) {
        return { ...commonIntel, level, garrison: breakdown };
    }
    return {
        ...commonIntel,
        level: MAX_SCOUT_DETAIL,
        garrison: breakdown,
        buildings: { ...target.buildings },
        research: { ...target.research },
        marchesOut: marchSlotsUsed(target),
    };
}
