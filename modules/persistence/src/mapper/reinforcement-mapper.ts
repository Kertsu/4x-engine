import type { Reinforcement } from "@4x-engine/core";

import type { reinforcements } from "../schema.js";

export type ReinforcementRow = typeof reinforcements.$inferSelect;

export function fromReinforcementRow(row: ReinforcementRow): Reinforcement {
    const { recalledAt, returnsAt, ...deployment } = row;
    return {
        ...deployment,
        recall: recalledAt && returnsAt ? { at: recalledAt, returnsAt } : null,
        defences: [],
    };
}
