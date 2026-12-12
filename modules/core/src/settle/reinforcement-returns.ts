import type { Colony } from "../colony/colony.js";
import { addAmounts } from "../shared/amounts.js";
import type { Completion } from "./completion.js";

export function reinforcementReturns(colony: Colony, now: Date): Completion[] {
    return colony.reinforcements.flatMap((row) => {
        if (
            row.senderColonyId !== colony.id ||
            row.returned ||
            !row.recall ||
            row.recall.returnsAt > now
        ) {
            return [];
        }

        return [
            {
                at: row.recall.returnsAt,
                apply: (current: Colony) => ({
                    ...current,
                    units: addAmounts(current.units, row.army),
                    reinforcements: current.reinforcements.map((existing) =>
                        existing.id === row.id ? { ...existing, returned: true } : existing
                    ),
                }),
            },
        ];
    });
}
