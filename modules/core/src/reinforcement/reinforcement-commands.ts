import type { Base } from "../base/base.js";
import { grantsAt } from "../base/grants.js";
import { baseModifiers } from "../base/modifiers.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { requireSameMap } from "../map/same-map.js";
import { baseCentre, travelSeconds } from "../map/tile.js";
import { reserveMarchUnits } from "../march/march-commands.js";
import { MarchErrors } from "../march/march.js";
import { total } from "../shared/amounts.js";
import { addMilliseconds, addSeconds } from "../shared/time.js";
import { ReinforcementErrors } from "./reinforcement-errors.js";
import { isGarrisoning, type RecalledReinforcement, type Reinforcement } from "./reinforcement.js";

/**
 * Sends from a settled base to a settled host. Throws `UNKNOWN_BASE` for self, `DIFFERENT_MAP`
 * for a host on another world's map, `NOT_ALLIED`, `ALREADY_REINFORCING`, `GARRISON_FULL`, or
 * what reserveMarchUnits throws.
 */
export function startReinforcement(
    pack: ContentPack,
    sender: Base,
    { id, host, allied }: { id: string; host: Base; allied: boolean },
    army: Army,
    now: Date
): { base: Base; reinforcement: Reinforcement } {
    if (sender.id === host.id) {
        throw MarchErrors.UNKNOWN_BASE("a base can't reinforce itself");
    }
    requireSameMap(sender, host);
    if (!allied) {
        throw ReinforcementErrors.NOT_ALLIED();
    }

    const garrison = host.reinforcements.filter(
        (row) => row.hostBaseId === host.id && isGarrisoning(row, now)
    );
    if (garrison.some((row) => row.senderBaseId === sender.id)) {
        throw ReinforcementErrors.ALREADY_REINFORCING();
    }

    const units = reserveMarchUnits(pack, sender, army, now);
    const capacity = grantsAt(pack, host, now).garrisonCapacity;
    const occupied = garrison.reduce((count, row) => count + total(row.army), 0);
    if (capacity !== null && occupied + total(army) > capacity) {
        throw ReinforcementErrors.GARRISON_FULL();
    }

    const leg = travelSeconds(
        pack,
        baseCentre(pack, sender.position),
        baseCentre(pack, host.position)
    );
    const row: Reinforcement = {
        id,
        senderBaseId: sender.id,
        hostBaseId: host.id,
        army: { ...army },
        modifiers: baseModifiers(pack, sender, now),
        startedAt: now,
        arrivesAt: addSeconds(now, leg),
        recall: null,
        returned: false,
        defences: [],
    };

    return {
        base: { ...sender, units, reinforcements: [...sender.reinforcements, row] },
        reinforcement: row,
    };
}

/** Turns the deployment home. Throws `REINFORCEMENT_NOT_RECALLABLE` unless due at the host or there. */
export function recallReinforcement(row: Reinforcement, now: Date): RecalledReinforcement {
    if (row.recall || now < row.startedAt) {
        throw ReinforcementErrors.REINFORCEMENT_NOT_RECALLABLE();
    }

    const travelledMs = Math.min(now.getTime(), row.arrivesAt.getTime()) - row.startedAt.getTime();
    return { ...row, recall: { at: now, returnsAt: addMilliseconds(now, travelledMs) } };
}
