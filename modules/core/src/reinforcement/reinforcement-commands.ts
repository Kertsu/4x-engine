import type { Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import { colonyModifiers } from "../colony/modifiers.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { colonyCentre, travelSeconds } from "../map/tile.js";
import { reserveMarchUnits } from "../march/march-commands.js";
import { MarchErrors } from "../march/march.js";
import { total } from "../shared/amounts.js";
import { addMilliseconds, addSeconds } from "../shared/time.js";
import { ReinforcementErrors } from "./reinforcement-errors.js";
import { isGarrisoning, type RecalledReinforcement, type Reinforcement } from "./reinforcement.js";

/**
 * Sends from a settled colony to a settled host. Throws `UNKNOWN_COLONY` for self,
 * `NOT_ALLIED`, `ALREADY_REINFORCING`, `GARRISON_FULL`, or what reserveMarchUnits throws.
 */
export function startReinforcement(
    pack: ContentPack,
    sender: Colony,
    { id, host, allied }: { id: string; host: Colony; allied: boolean },
    army: Army,
    now: Date
): { colony: Colony; reinforcement: Reinforcement } {
    if (sender.id === host.id) {
        throw MarchErrors.UNKNOWN_COLONY("a colony can't reinforce itself");
    }
    if (!allied) {
        throw ReinforcementErrors.NOT_ALLIED();
    }

    const garrison = host.reinforcements.filter(
        (row) => row.hostColonyId === host.id && isGarrisoning(row, now)
    );
    if (garrison.some((row) => row.senderColonyId === sender.id)) {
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
        colonyCentre(pack, sender.position),
        colonyCentre(pack, host.position)
    );
    const row: Reinforcement = {
        id,
        senderColonyId: sender.id,
        hostColonyId: host.id,
        army: { ...army },
        modifiers: colonyModifiers(pack, sender, now),
        startedAt: now,
        arrivesAt: addSeconds(now, leg),
        recall: null,
        returned: false,
        defences: [],
    };

    return {
        colony: { ...sender, units, reinforcements: [...sender.reinforcements, row] },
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
