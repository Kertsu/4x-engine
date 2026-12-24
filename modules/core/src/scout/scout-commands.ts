import type { Base } from "../base/base.js";
import { baseTravelSpeed } from "../base/effects.js";
import { grantsAt } from "../base/grants.js";
import { deductResources } from "../base/inventory.js";
import { endShields, isShielded } from "../base/shield.js";
import { ContentErrors, type ContentPack, type GrantSource } from "../content/content-pack.js";
import { requireSameMap } from "../map/same-map.js";
import { baseCentre, travelSecondsAtRate } from "../map/tile.js";
import { addMilliseconds, addSeconds, SECONDS_PER_HOUR } from "../shared/time.js";
import { ScoutErrors } from "./scout-errors.js";
import { isScoutOut, type Scout } from "./scout.js";

type ScoutOrder = {
    id: string;
    target: Base | null;
    allied: boolean;
    scouts: ReadonlyArray<Scout>;
    senderExtraGrants?: Array<GrantSource>;
    targetExtraGrants?: Array<GrantSource>;
};

/**
 * Dispatches once both bases are settled to `now`. The caller supplies current alliance
 * membership and outgoing scouts, and saves the changed sender and the scout together.
 * Throws `UNKNOWN_BASE` for a missing target or self, `DIFFERENT_MAP` for a target on another
 * world's map, `SCOUTING_NOT_ALLOWED` at zero slots,
 * `ALLIED_TARGET` for an ally, `TARGET_SHIELDED` under a shield, `SCOUT_LIMIT_REACHED` at the slot
 * limit, `INSUFFICIENT_RESOURCES` if cost cannot be paid, or `INVALID_CONTENT_PACK` if runtime
 * grants enable scouts without a default speed.
 */
export function startScout(
    pack: ContentPack,
    sender: Base,
    { id, target, allied, scouts, senderExtraGrants, targetExtraGrants }: ScoutOrder,
    now: Date
): { base: Base; scout: Scout } {
    if (!target || target.id === sender.id) {
        throw ScoutErrors.UNKNOWN_BASE();
    }
    requireSameMap(sender, target);
    const slots = grantsAt(pack, sender, now, senderExtraGrants).scouts;
    if (slots === 0) {
        throw ScoutErrors.SCOUTING_NOT_ALLOWED();
    }
    if (allied) {
        throw ScoutErrors.ALLIED_TARGET();
    }
    if (isShielded(pack, target, now, targetExtraGrants)) {
        throw ScoutErrors.TARGET_SHIELDED();
    }
    const out = scouts.filter(
        (scout) => scout.senderBaseId === sender.id && isScoutOut(scout, now)
    ).length;
    if (out >= slots) {
        throw ScoutErrors.SCOUT_LIMIT_REACHED();
    }

    const resources = deductResources(sender.resources, pack.base.scoutCost);
    const defaultSpeed = pack.base.scoutSpeed;
    if (defaultSpeed === undefined) {
        throw ContentErrors.INVALID_CONTENT_PACK("a positive speed is required to send scouts");
    }
    const speed = baseTravelSpeed(pack, sender, "scoutSpeed", defaultSpeed);
    const leg = travelSecondsAtRate(
        baseCentre(pack, sender.position),
        baseCentre(pack, target.position),
        SECONDS_PER_HOUR / speed
    );
    const arrivesAt = addSeconds(now, leg);

    return {
        base: { ...endShields(pack, sender, now), resources },
        scout: {
            id,
            senderBaseId: sender.id,
            targetBaseId: target.id,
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
