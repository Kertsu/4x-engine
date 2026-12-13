import type { Colony } from "../colony/colony.js";
import type { ContentPack } from "../content/content-pack.js";
import { admitWounded } from "../hospital/hospital.js";
import {
    reinforcementLost,
    reinforcementSurvivors,
    withDefence,
    type Reinforcement,
    type ReinforcementDefence,
} from "../reinforcement/reinforcement.js";
import { fileReport } from "../report/report.js";
import { addAmounts } from "../shared/amounts.js";
import type { Completion } from "./completion.js";

/**
 * The colony's own deployments with the defences their hosts landed, by deployment id (see
 * settleWith). Rows without an entry keep the defences they were loaded with.
 */
export function withResolvedDefences(
    colony: Colony,
    defences: ReadonlyMap<string, Array<ReinforcementDefence>>
): Colony {
    if (defences.size === 0) {
        return colony;
    }

    return {
        ...colony,
        reinforcements: colony.reinforcements.map((row) => {
            const resolved = defences.get(row.id);
            return resolved && row.senderColonyId === colony.id
                ? resolved.reduce(withDefence, { ...row, defences: [] } as Reinforcement)
                : row;
        }),
    };
}

/**
 * A `garrison.fought` report, dated at its landing, for each defence of the colony's own
 * deployments after `since` and by `now`.
 */
export function reinforcementDefences(colony: Colony, since: Date, now: Date): Array<Completion> {
    return colony.reinforcements.flatMap((row) =>
        row.senderColonyId !== colony.id
            ? []
            : row.defences
                  .filter((defence) => defence.at > since && defence.at <= now)
                  .map((defence) => ({
                      at: defence.at,
                      apply: (current: Colony) => ({
                          ...current,
                          reports: fileReport(current.reports, {
                              id: `${defence.attackId}:${row.id}`,
                              type: "garrison.fought",
                              at: defence.at,
                              profileColonyIds: [row.hostColonyId, defence.attackerColonyId],
                              payload: {
                                  reinforcementId: row.id,
                                  hostColonyId: row.hostColonyId,
                                  attackId: defence.attackId,
                                  attackerColonyId: defence.attackerColonyId,
                                  winner: defence.winner,
                                  lost: defence.lost,
                              },
                          }),
                      }),
                  }))
    );
}

/**
 * Deployments that are home by `now`: survivors rejoin the colony, and its own hospital admits
 * the wounded among every unit lost on the way (see admitWounded); the rest are dead.
 */
export function reinforcementReturns(
    pack: ContentPack,
    colony: Colony,
    now: Date
): Array<Completion> {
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
                apply: (current: Colony) => {
                    const { colony: healed } = admitWounded(pack, current, reinforcementLost(row));
                    return {
                        ...healed,
                        units: addAmounts(healed.units, reinforcementSurvivors(row)),
                        reinforcements: healed.reinforcements.map((existing) =>
                            existing.id === row.id ? { ...existing, returned: true } : existing
                        ),
                    };
                },
            },
        ];
    });
}
