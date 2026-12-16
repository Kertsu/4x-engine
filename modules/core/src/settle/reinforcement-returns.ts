import type { Base } from "../base/base.js";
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
 * The base's own deployments with the defences their hosts landed, by deployment id (see
 * settleWith). Rows without an entry keep the defences they were loaded with.
 */
export function withResolvedDefences(
    base: Base,
    defences: ReadonlyMap<string, Array<ReinforcementDefence>>
): Base {
    if (defences.size === 0) {
        return base;
    }

    return {
        ...base,
        reinforcements: base.reinforcements.map((row) => {
            const resolved = defences.get(row.id);
            return resolved && row.senderBaseId === base.id
                ? resolved.reduce(withDefence, { ...row, defences: [] } as Reinforcement)
                : row;
        }),
    };
}

/**
 * A `garrison.fought` report, dated at its landing, for each defence of the base's own
 * deployments after `since` and by `now`.
 */
export function reinforcementDefences(base: Base, since: Date, now: Date): Array<Completion> {
    return base.reinforcements.flatMap((row) =>
        row.senderBaseId !== base.id
            ? []
            : row.defences
                  .filter((defence) => defence.at > since && defence.at <= now)
                  .map((defence) => ({
                      at: defence.at,
                      apply: (current: Base) => ({
                          ...current,
                          reports: fileReport(current.reports, {
                              id: `${defence.attackId}:${row.id}`,
                              type: "garrison.fought",
                              at: defence.at,
                              profileBaseIds: [row.hostBaseId, defence.attackerBaseId],
                              payload: {
                                  reinforcementId: row.id,
                                  hostBaseId: row.hostBaseId,
                                  attackId: defence.attackId,
                                  attackerBaseId: defence.attackerBaseId,
                                  winner: defence.winner,
                                  lost: defence.lost,
                              },
                          }),
                      }),
                  }))
    );
}

/**
 * Deployments that are home by `now`: survivors rejoin the base, and its own hospital admits
 * the wounded among every unit lost on the way (see admitWounded); the rest are dead.
 */
export function reinforcementReturns(pack: ContentPack, base: Base, now: Date): Array<Completion> {
    return base.reinforcements.flatMap((row) => {
        if (
            row.senderBaseId !== base.id ||
            row.returned ||
            !row.recall ||
            row.recall.returnsAt > now
        ) {
            return [];
        }

        return [
            {
                at: row.recall.returnsAt,
                apply: (current: Base) => {
                    const { base: healed } = admitWounded(pack, current, reinforcementLost(row));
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
