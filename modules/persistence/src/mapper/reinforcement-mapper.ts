import type { Reinforcement, ReinforcementDefence } from "@4x-engine/core";

import type { reinforcements, StoredDefence } from "../schema.js";

export type ReinforcementRow = typeof reinforcements.$inferSelect;

export function fromReinforcementRow(row: ReinforcementRow): Reinforcement {
    const { recalledAt, returnsAt, defences, ...deployment } = row;
    return {
        ...deployment,
        recall: recalledAt && returnsAt ? { at: recalledAt, returnsAt } : null,
        defences: fromStoredDefences(defences),
    };
}

export function fromStoredDefences(defences: Array<StoredDefence>): Array<ReinforcementDefence> {
    return defences.map(({ at, ...defence }) => ({ ...defence, at: new Date(at) }));
}

export function toStoredDefences(defences: Array<ReinforcementDefence>): Array<StoredDefence> {
    return defences.map(({ at, ...defence }) => ({ ...defence, at: at.toISOString() }));
}
