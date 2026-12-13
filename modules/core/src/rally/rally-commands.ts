import { AllianceErrors } from "../alliance/alliance-errors.js";
import type { Membership } from "../alliance/alliance.js";
import type { RallyColonyAttack } from "../attack/incoming-attack.js";
import { getMarch, type Colony } from "../colony/colony.js";
import { colonyEffectPercent } from "../colony/effects.js";
import { grantsAt } from "../colony/grants.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import type { RallySpawnArrival } from "../map/spawn.js";
import { colonyCentre, travelSeconds, type Tile } from "../map/tile.js";
import {
    attackDestination,
    dispatchMarch,
    endAttackShield,
    requireOtherColony,
    spawnDestination,
} from "../march/march-commands.js";
import { MarchErrors, type March } from "../march/march.js";
import { total } from "../shared/amounts.js";
import { addSeconds } from "../shared/time.js";
import { RallyErrors } from "./rally-errors.js";
import {
    rallyParticipantsAt,
    rallyTargetCentre,
    type Rally,
    type RallyDeployment,
    type RallyTarget,
} from "./rally.js";

type RallyStart = { id: string; waitSeconds: number };

/**
 * Reserves the leader's deployment on a settled colony and creates its single spawn arrival.
 * Throws `NOT_IN_ALLIANCE`, `INVALID_RALLY_WAIT`, `UNKNOWN_SPAWN`, `RALLY_FULL` or the march dispatch errors.
 */
export function startSpawnRally(
    pack: ContentPack,
    colony: Colony,
    request: RallyStart & { spawnId: string },
    army: Army,
    allianceId: string | null,
    now: Date
): { colony: Colony; rally: Rally; arrival: RallySpawnArrival } {
    requireRallyStart(pack, allianceId, request.waitSeconds);
    const { destination } = spawnDestination(pack, request);
    const target = {
        spawnId: destination.spawnId,
        encounterId: destination.encounterId,
        level: destination.level,
        position: destination.target,
    };
    const started = startRally(pack, colony, target, { ...request, allianceId, army, now });

    return {
        ...started,
        arrival: {
            spawnId: request.spawnId,
            marchId: request.id,
            arrivesAt: started.rally.arrivesAt,
            rallyId: request.id,
        },
    };
}

/**
 * Reserves the leader's deployment and creates one attack on the settled target colony.
 * Throws `NOT_IN_ALLIANCE`, `INVALID_RALLY_WAIT`, `UNKNOWN_COLONY`, `ALLIED_TARGET`,
 * `TARGET_SHIELDED`, `RALLY_FULL` or the march dispatch errors.
 */
export function startColonyRally(
    pack: ContentPack,
    colony: Colony,
    request: RallyStart & { target: Colony; allied?: boolean },
    army: Army,
    allianceId: string | null,
    now: Date
): { colony: Colony; rally: Rally; attack: RallyColonyAttack } {
    requireRallyStart(pack, allianceId, request.waitSeconds);
    const destination = attackDestination(pack, colony, request, now);
    const target = { colonyId: destination.targetColonyId, position: destination.target };
    const started = startRally(pack, endAttackShield(pack, colony), target, {
        ...request,
        allianceId,
        army,
        now,
    });

    return {
        ...started,
        attack: {
            marchId: request.id,
            rallyId: request.id,
            attackerColonyId: colony.id,
            arrivesAt: started.rally.arrivesAt,
            result: null,
        },
    };
}

function startRally(
    pack: ContentPack,
    colony: Colony,
    target: RallyTarget,
    {
        id,
        waitSeconds,
        army,
        allianceId,
        now,
    }: RallyStart & { army: Army; allianceId: string; now: Date }
): { colony: Colony; rally: Rally } {
    const origin = colonyCentre(pack, colony.position);
    const leg = travelSeconds(pack, origin, rallyTargetCentre(pack, target));
    const launchAt = addSeconds(now, waitSeconds);
    const arrivesAt = addSeconds(launchAt, leg);
    const sent = dispatchMarch(pack, colony, rallyDestination(target, id, { id, launchAt }), army, {
        startedAt: now,
        arrivesAt,
        returnsAt: addSeconds(arrivesAt, leg),
    });

    const capacity = grantsAt(pack, colony, now).rallySize;
    requireCapacity(capacity, total(army));
    const leader = deploymentOf(pack, sent, getMarch(sent, id), origin, now);
    const rally: Rally = {
        id,
        allianceId,
        target,
        launchAt,
        arrivesAt,
        capacity,
        leader,
        joins: [],
    };
    return { colony: sent, rally };
}

/** Throws `NOT_IN_ALLIANCE` or `INVALID_RALLY_WAIT` before resolving a target. */
export function requireRallyStart(
    pack: ContentPack,
    allianceId: string | null,
    waitSeconds: number
): asserts allianceId is string {
    if (!allianceId) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }
    if (!pack.colony.rallyWaitSeconds?.includes(waitSeconds)) {
        throw RallyErrors.INVALID_RALLY_WAIT("choose a wait configured in rallyWaitSeconds");
    }
}

/**
 * Reserves a march from a settled colony to the leader, then to the rally's target.
 * Throws `OWN_RALLY`, `NOT_ALLIED`, `ALREADY_JOINED`, `RALLY_NOT_GATHERING`, `RALLY_TOO_FAR`,
 * `RALLY_FULL`, `UNKNOWN_COLONY` for the target itself, or the march dispatch errors.
 */
export function joinRally(
    pack: ContentPack,
    colony: Colony,
    rally: Rally,
    marchId: string,
    army: Army,
    allianceId: string | null,
    now: Date
): { colony: Colony; join: RallyDeployment } {
    if (rally.leader.colonyId === colony.id) {
        throw RallyErrors.OWN_RALLY();
    }
    if (rally.allianceId !== allianceId) {
        throw RallyErrors.NOT_ALLIED();
    }
    if (rally.joins.some((join) => join.colonyId === colony.id)) {
        throw RallyErrors.ALREADY_JOINED();
    }
    if (now >= rally.launchAt || rally.leader.recalledAt) {
        throw RallyErrors.RALLY_NOT_GATHERING();
    }

    const { target, arrivesAt, launchAt } = rally;
    const colonyTarget = "colonyId" in target;
    if (colonyTarget) {
        requireOtherColony(colony.id, target.colonyId);
    }
    const origin = colonyCentre(pack, colony.position);
    const reachesLeaderAt = addSeconds(now, travelSeconds(pack, origin, rally.leader.origin));
    if (reachesLeaderAt > rally.launchAt) {
        throw RallyErrors.RALLY_TOO_FAR();
    }

    const sent = dispatchMarch(
        pack,
        colonyTarget ? endAttackShield(pack, colony) : colony,
        rallyDestination(target, marchId, { id: rally.id, launchAt }),
        army,
        {
            startedAt: now,
            arrivesAt,
            returnsAt: addSeconds(
                arrivesAt,
                travelSeconds(pack, rallyTargetCentre(pack, target), origin)
            ),
        }
    );
    const committed = rallyParticipantsAt(rally, [], now).reduce(
        (size, participant) => size + total(participant.army),
        0
    );
    requireCapacity(rally.capacity, committed + total(army));

    return {
        colony: sent,
        join: deploymentOf(pack, sent, getMarch(sent, marchId), origin, reachesLeaderAt),
    };
}

/** Turns back a join or the whole rally. Throws `MARCH_NOT_RECALLABLE` if neither is possible. */
export function recallRally(
    rally: Rally,
    colonyId: string,
    memberships: Array<Membership>,
    now: Date
): Rally {
    if (now >= rally.arrivesAt || (now >= rally.launchAt && rally.leader.colonyId !== colonyId)) {
        throw MarchErrors.MARCH_NOT_RECALLABLE();
    }

    const caller = rallyParticipantsAt(rally, memberships, now).find(
        (entry) => entry.colonyId === colonyId
    );
    if (!caller) {
        throw MarchErrors.MARCH_NOT_RECALLABLE();
    }

    return caller === rally.leader
        ? { ...rally, leader: { ...caller, recalledAt: now } }
        : {
              ...rally,
              joins: rally.joins.map((join) =>
                  join === caller ? { ...join, recalledAt: now } : join
              ),
          };
}

function rallyDestination(target: RallyTarget, id: string, rally: NonNullable<March["rally"]>) {
    return {
        id,
        spawnId: "spawnId" in target ? target.spawnId : null,
        encounterId: "spawnId" in target ? target.encounterId : null,
        level: "spawnId" in target ? target.level : null,
        targetColonyId: "colonyId" in target ? target.colonyId : null,
        nodeId: null,
        gather: null,
        target: target.position,
        rally,
    };
}

function deploymentOf(
    pack: ContentPack,
    colony: Colony,
    march: March,
    origin: Tile,
    reachesLeaderAt: Date
): RallyDeployment {
    return {
        colonyId: colony.id,
        marchId: march.id,
        origin,
        army: march.army,
        modifiers: march.modifiers,
        loadPercent: colonyEffectPercent(pack, colony, "load"),
        startedAt: march.startedAt,
        reachesLeaderAt,
        recalledAt: null,
    };
}

function requireCapacity(capacity: number | null, size: number): void {
    if (capacity !== null && size > capacity) {
        throw RallyErrors.RALLY_FULL(`at most ${capacity} units in the rally`);
    }
}
