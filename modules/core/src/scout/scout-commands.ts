import type { Colony } from "../colony/colony.js";
import { colonyTravelSpeed } from "../colony/effects.js";
import { grantsAt } from "../colony/grants.js";
import { deductResources } from "../colony/inventory.js";
import { ContentErrors, type ContentPack, type GrantSource } from "../content/content-pack.js";
import { endShieldPerks } from "../item/perk.js";
import { colonyCentre, travelSecondsAtRate } from "../map/tile.js";
import { addMilliseconds, addSeconds, SECONDS_PER_HOUR } from "../shared/time.js";
import { ScoutErrors } from "./scout-errors.js";
import { isScoutOut, type Scout } from "./scout.js";

type ScoutOrder = {
    id: string;
    target: Colony | null;
    allied: boolean;
    scouts: ReadonlyArray<Scout>;
    senderExtraGrants?: Array<GrantSource>;
    targetExtraGrants?: Array<GrantSource>;
};

/**
 * Dispatches once both colonies are settled to `now`. The caller supplies current alliance
 * membership and outgoing scouts, and saves the changed sender and the scout together.
 * Throws `UNKNOWN_COLONY` for a missing target or self, `SCOUTING_NOT_ALLOWED` at zero slots,
 * `ALLIED_TARGET` for an ally, `TARGET_SHIELDED` under a shield, `SCOUT_LIMIT_REACHED` at the slot
 * limit, `INSUFFICIENT_RESOURCES` if cost cannot be paid, or `INVALID_CONTENT_PACK` if runtime
 * grants enable scouts without a default speed.
 */
export function startScout(
    pack: ContentPack,
    sender: Colony,
    { id, target, allied, scouts, senderExtraGrants, targetExtraGrants }: ScoutOrder,
    now: Date
): { colony: Colony; scout: Scout } {
    if (!target || target.id === sender.id) {
        throw ScoutErrors.UNKNOWN_COLONY();
    }
    const slots = grantsAt(pack, sender, now, senderExtraGrants).scouts;
    if (slots === 0) {
        throw ScoutErrors.SCOUTING_NOT_ALLOWED();
    }
    if (allied) {
        throw ScoutErrors.ALLIED_TARGET();
    }
    if (grantsAt(pack, target, now, targetExtraGrants).shield > 0) {
        throw ScoutErrors.TARGET_SHIELDED();
    }
    const out = scouts.filter(
        (scout) => scout.senderColonyId === sender.id && isScoutOut(scout, now)
    ).length;
    if (out >= slots) {
        throw ScoutErrors.SCOUT_LIMIT_REACHED();
    }

    const resources = deductResources(sender.resources, pack.colony.scoutCost);
    const defaultSpeed = pack.colony.scoutSpeed;
    if (defaultSpeed === undefined) {
        throw ContentErrors.INVALID_CONTENT_PACK("a positive speed is required to send scouts");
    }
    const speed = colonyTravelSpeed(pack, sender, "scoutSpeed", defaultSpeed);
    const leg = travelSecondsAtRate(
        colonyCentre(pack, sender.position),
        colonyCentre(pack, target.position),
        SECONDS_PER_HOUR / speed
    );
    const arrivesAt = addSeconds(now, leg);

    return {
        colony: { ...endShieldPerks(pack, sender), resources },
        scout: {
            id,
            senderColonyId: sender.id,
            targetColonyId: target.id,
            startedAt: now,
            arrivesAt,
            returnsAt: addSeconds(arrivesAt, leg),
            recalledAt: null,
        },
    };
}

/** Turns the scout around. Throws `SCOUT_NOT_RECALLABLE` unless it is still outbound. */
export function recallScout(scout: Scout, now: Date): Scout {
    if (scout.recalledAt || now < scout.startedAt || now >= scout.arrivesAt) {
        throw ScoutErrors.SCOUT_NOT_RECALLABLE();
    }

    const travelledMs = now.getTime() - scout.startedAt.getTime();
    return { ...scout, recalledAt: now, returnsAt: addMilliseconds(now, travelledMs) };
}
