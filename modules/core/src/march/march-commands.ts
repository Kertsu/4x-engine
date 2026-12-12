import { sameColony, type Allied } from "../alliance/alliance.js";
import type { SoloColonyAttack } from "../attack/incoming-attack.js";
import { replaceMarch, type Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import { colonyModifiers } from "../colony/modifiers.js";
import { requireValidArmy } from "../combat/army.js";
import { CombatErrors } from "../combat/combat-errors.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { GatherErrors, type NodeArrival } from "../gather/node.js";
import { isShieldPerk } from "../item/perk.js";
import { levelOf } from "../map/spawn.js";
import { colonyCentre, travelSeconds, type Tile } from "../map/tile.js";
import { RallyErrors } from "../rally/rally-errors.js";
import { roleEffectPercent, roleLoadPercent } from "../role/role.js";
import { settle } from "../settle/settle.js";
import { total } from "../shared/amounts.js";
import { CommonErrors } from "../shared/domain-error.js";
import { addMilliseconds, MS_PER_SECOND } from "../shared/time.js";
import {
    isGathering,
    KEPT_RETURNED_MARCHES,
    MarchErrors,
    type March,
    type MarchDestination,
    type RecallMode,
} from "./march.js";

/** A march's way back takes as long as its way out. */
const LEGS_PER_ROUND_TRIP = 2;

/**
 * Sends units from a settled colony to a spawn. Travel each way is the straight-line distance
 * from the colony to the spawn × the map's `secondsPerTile` (see travelSeconds).
 * Marches out at once are limited by the `marches` grant, and units in one march by the
 * `marchSize` grant, if any source sets it. Units leave the colony now; the fight
 * is resolved on arrival.
 *
 * Throws `UNKNOWN_SPAWN` for a spawn the map doesn't have, `RALLY_REQUIRED` for a
 * rally-only encounter, and what dispatchMarch throws.
 */
export function startMarch(
    pack: ContentPack,
    colony: Colony,
    march: { id: string; spawnId: string },
    army: Army,
    now: Date
): Colony {
    const { spawn, destination } = spawnDestination(pack, march);
    if (levelOf(pack, spawn)?.rallyOnly) {
        throw RallyErrors.RALLY_REQUIRED();
    }
    return launch(pack, colony, destination, army, now);
}

/** Finds the spawn and describes the march to it. Throws `UNKNOWN_SPAWN` if absent. */
export function spawnDestination(pack: ContentPack, march: { id: string; spawnId: string }) {
    const spawn = pack.map.spawns.find((candidate) => candidate.id === march.spawnId);
    if (!spawn) {
        throw MarchErrors.UNKNOWN_SPAWN(`unknown spawn "${march.spawnId}"`);
    }

    const destination = {
        id: march.id,
        spawnId: march.spawnId,
        encounterId: spawn.encounterId,
        level: spawn.level,
        targetColonyId: null,
        nodeId: null,
        gather: null,
        target: { x: spawn.x, y: spawn.y },
    } satisfies MarchDestination;

    return { spawn, destination };
}

/**
 * Sends units from a settled colony to attack another colony, settled to `now`, like startMarch.
 * Travel is measured centre to centre. The caller records `attackOf` on the target. Attacking ends
 * the sender's own shield perks.
 *
 * Throws `UNKNOWN_COLONY` for the colony itself, `ALLIED_TARGET` when the caller says the two are
 * allied now, `TARGET_SHIELDED` while the target has a shield, and what launch throws.
 */
export function startAttack(
    pack: ContentPack,
    colony: Colony,
    march: { id: string; target: Colony; allied?: boolean },
    army: Army,
    now: Date
): Colony {
    const destination = attackDestination(pack, colony, march, now);

    return launch(
        pack,
        endAttackShield(pack, colony),
        destination,
        army,
        now,
        colonyCentre(pack, destination.target)
    );
}

/** Describes a colony attack. Throws `UNKNOWN_COLONY`, `ALLIED_TARGET` or `TARGET_SHIELDED`. */
export function attackDestination(
    pack: ContentPack,
    colony: Colony,
    march: { id: string; target: Colony; allied?: boolean },
    now: Date
) {
    const { target } = march;

    requireOtherColony(colony.id, target.id);
    if (march.allied) {
        throw MarchErrors.ALLIED_TARGET("a colony can't attack an ally");
    }
    if (grantsAt(pack, target, now).shield > 0) {
        throw MarchErrors.TARGET_SHIELDED();
    }

    return {
        id: march.id,
        spawnId: null,
        encounterId: null,
        level: null,
        targetColonyId: target.id,
        nodeId: null,
        gather: null,
        target: target.position,
    } satisfies MarchDestination;
}

/** Throws `UNKNOWN_COLONY` when the attacker is also the target. */
export function requireOtherColony(attackerId: string, targetId: string): void {
    if (attackerId === targetId) {
        throw MarchErrors.UNKNOWN_COLONY("a colony can't attack itself");
    }
}

export function endAttackShield(pack: ContentPack, colony: Colony): Colony {
    return { ...colony, perks: colony.perks.filter((perk) => !isShieldPerk(pack, perk)) };
}

/** What the defender records when `march` (just sent by `attacker`) is on its way. */
export function attackOf(pack: ContentPack, attacker: Colony, march: March): SoloColonyAttack {
    return {
        marchId: march.id,
        attackerColonyId: attacker.id,
        arrivesAt: march.arrivesAt,
        army: march.army,
        modifiers: march.modifiers,
        loadPercent: roleLoadPercent(pack, attacker),
        result: null,
    };
}

/**
 * Sends units from a settled colony to gather at a resource node, like startMarch. The march
 * carries the role's `load` and `gatherSpeed` percents with it. The caller records
 * `nodeArrivalOf` for it.
 *
 * Throws `UNKNOWN_NODE` for a node the map doesn't have, and what launch throws.
 */
export function startGather(
    pack: ContentPack,
    colony: Colony,
    march: { id: string; nodeId: string },
    army: Army,
    now: Date
): Colony {
    const node = pack.map.nodes.find((candidate) => candidate.id === march.nodeId);
    if (!node) {
        throw GatherErrors.UNKNOWN_NODE(`unknown node "${march.nodeId}"`);
    }

    const destination: MarchDestination = {
        id: march.id,
        spawnId: null,
        encounterId: null,
        level: null,
        targetColonyId: null,
        nodeId: node.id,
        gather: {
            loadPercent: roleLoadPercent(pack, colony),
            speedPercent: roleEffectPercent(pack, colony, "gatherSpeed"),
            recalledAt: null,
        },
        target: { x: node.x, y: node.y },
    };

    return launch(pack, colony, destination, army, now);
}

/**
 * Settles the colony, takes `army` out of it and adds the march, dropping the oldest returned
 * march past KEPT_RETURNED_MARCHES. Travel is measured to `aim`: a colony's centre, or the target
 * tile.
 *
 * Throws `INVALID_COUNT` for an empty army, what requireValidArmy throws,
 * `MARCH_LIMIT_REACHED`, `MARCH_SIZE_EXCEEDED`, and `INSUFFICIENT_UNITS`.
 */
function launch(
    pack: ContentPack,
    colony: Colony,
    destination: MarchDestination,
    army: Army,
    now: Date,
    aim: Tile = destination.target
): Colony {
    const settled = settle(pack, colony, now);
    const legMs = travelSeconds(pack, colonyCentre(pack, settled.position), aim) * MS_PER_SECOND;
    return dispatchMarch(pack, settled, destination, army, {
        startedAt: now,
        arrivesAt: addMilliseconds(now, legMs),
        returnsAt: addMilliseconds(now, LEGS_PER_ROUND_TRIP * legMs),
    });
}

/**
 * Reserves the troops and slot on an already settled colony and snapshots its modifiers.
 * Throws `INVALID_COUNT`, `MARCH_LIMIT_REACHED`, `MARCH_SIZE_EXCEEDED`,
 * `INSUFFICIENT_UNITS`, or what requireValidArmy throws.
 */
export function dispatchMarch(
    pack: ContentPack,
    colony: Colony,
    destination: MarchDestination,
    army: Army,
    times: Pick<March, "startedAt" | "arrivesAt" | "returnsAt">
): Colony {
    const units = reserveMarchUnits(pack, colony, army, times.startedAt);

    const march: March = {
        ...destination,
        ...times,
        army: { ...army },
        modifiers: colonyModifiers(pack, colony, times.startedAt),
        result: null,
        returned: false,
    };

    return { ...colony, units, marches: [...keptMarches(colony.marches), march] };
}

/**
 * Throws `INVALID_COUNT` for an empty army, what requireValidArmy throws, `MARCH_LIMIT_REACHED`
 * when every march slot is out, `MARCH_SIZE_EXCEEDED` past the `marchSize` grant, and
 * `INSUFFICIENT_UNITS` when the army isn't at home.
 */
export function reserveMarchUnits(pack: ContentPack, colony: Colony, army: Army, now: Date): Army {
    const counts = Object.values(army);
    if (counts.length === 0) {
        throw CombatErrors.INVALID_COUNT("a march needs at least one unit");
    }

    requireValidArmy(pack, army);

    const grants = grantsAt(pack, colony, now);
    const marchesOut =
        colony.marches.filter((march) => !march.returned).length +
        colony.reinforcements.filter((row) => row.senderColonyId === colony.id && !row.returned)
            .length;
    if (marchesOut >= grants.marches) {
        throw MarchErrors.MARCH_LIMIT_REACHED(`at most ${grants.marches} marches at once`);
    }

    const size = total(army);
    if (grants.marchSize !== null && size > grants.marchSize) {
        throw MarchErrors.MARCH_SIZE_EXCEEDED(`at most ${grants.marchSize} units in one march`);
    }

    const units = { ...colony.units };
    for (const [unitId, count] of Object.entries(army)) {
        if ((units[unitId] ?? 0) < count) {
            throw MarchErrors.INSUFFICIENT_UNITS(`not enough ${unitId}`);
        }
        units[unitId] -= count;
    }

    return units;
}

/** The colony's marches without the returned ones that a new march pushes past the limit. */
function keptMarches(marches: March[]): March[] {
    const returned = marches.filter((march) => march.returned);
    const droppedCount = Math.max(0, returned.length - KEPT_RETURNED_MARCHES + 1);
    const droppedIds = new Set(returned.slice(0, droppedCount).map((march) => march.id));

    return marches.filter((march) => !droppedIds.has(march.id));
}

/**
 * Brings a march home early, on a settled colony.
 *
 * - `walk`: an outbound march turns around now and takes as long to come back as it has
 *   travelled, so `returnsAt = now + (now - startedAt)`. It never arrives: its result is
 *   `recalled`, `arrivesAt` becomes `now` (the turn-around), and every unit comes home.
 * - `instant`: the march is home now, outbound or already returning. An outbound march becomes
 *   `recalled` as with `walk`; a returning one keeps its result. The hook for a future teleport.
 *
 * A march gathering at a node leaves it now with what it has gathered and walks home one leg
 * (`instant`: is home now); `nodeArrivals` must hold every arrival at its node up to now, and the
 * caller records `recalledAt` on its arrival row. The caller must forget the march's spawn or node
 * arrival when the result becomes `recalled`.
 *
 * Throws `NOT_FOUND` for an unknown march, and `MARCH_NOT_RECALLABLE` for one already home, or
 * for `walk` once the march has arrived (except while it gathers).
 */
export function recallMarch(
    pack: ContentPack,
    colony: Colony,
    marchId: string,
    now: Date,
    mode: RecallMode,
    nodeArrivals: NodeArrival[] = [],
    allied: Allied = sameColony
): Colony {
    const settled = settle(pack, colony, now);
    const march = settled.marches.find((candidate) => candidate.id === marchId);
    if (!march) {
        throw CommonErrors.NOT_FOUND("march not found");
    }

    if (march.rally) {
        throw MarchErrors.MARCH_NOT_RECALLABLE("use the rally recall command");
    }

    if (isGathering(march, now)) {
        const recalledOnNode = replaceMarch(settled, {
            ...march,
            gather: { ...march.gather!, recalledAt: now },
        });
        const leftNode = settle(pack, recalledOnNode, now, { nodeArrivals, allied });

        return mode === "walk" ? leftNode : recallMarch(pack, leftNode, marchId, now, "instant");
    }

    if (march.returned || (mode === "walk" && march.result)) {
        throw MarchErrors.MARCH_NOT_RECALLABLE();
    }

    const travelledMs = now.getTime() - march.startedAt.getTime();
    const recalled: March = march.result
        ? { ...march, returnsAt: now }
        : {
              ...march,
              result: { outcome: "recalled" },
              arrivesAt: now,
              returnsAt: mode === "walk" ? addMilliseconds(now, travelledMs) : now,
          };

    // An instant recall is due now, so settling brings the units home at once.
    return settle(pack, replaceMarch(settled, recalled), now);
}
