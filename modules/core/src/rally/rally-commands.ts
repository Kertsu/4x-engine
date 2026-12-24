import { AllianceErrors } from "../alliance/alliance-errors.js";
import type { RallyBaseAttack } from "../attack/incoming-attack.js";
import { getMarch, type Base } from "../base/base.js";
import { baseEffectPercent } from "../base/effects.js";
import { grantsAt } from "../base/grants.js";
import { endShields } from "../base/shield.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { MapErrors } from "../map/map-errors.js";
import type { RallySpawnArrival } from "../map/spawn.js";
import { baseCentre, travelSeconds, type Tile } from "../map/tile.js";
import {
    attackDestination,
    dispatchMarch,
    requireOtherBase,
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

type RallyStart = {
    id: string;
    /** The id of its launch on the scheduled list. */
    launchId: string;
    waitSeconds: number;
};

/**
 * Reserves the leader's deployment on a settled base and creates its single spawn arrival.
 * Throws `NOT_IN_ALLIANCE`, `INVALID_RALLY_WAIT`, `UNKNOWN_SPAWN`, `RALLY_FULL` or the march dispatch errors.
 */
export function startSpawnRally(
    pack: ContentPack,
    base: Base,
    request: RallyStart & { spawnId: string },
    army: Army,
    allianceId: string | null,
    now: Date
): { base: Base; rally: Rally; arrival: RallySpawnArrival } {
    requireRallyStart(pack, allianceId, request.waitSeconds);
    const { destination } = spawnDestination(pack, request);
    const target = {
        spawnId: destination.spawnId,
        encounterId: destination.encounterId,
        level: destination.level,
        position: destination.target,
    };
    const started = startRally(pack, base, target, { ...request, allianceId, army, now });

    return {
        ...started,
        arrival: {
            worldId: started.rally.worldId,
            spawnId: request.spawnId,
            marchId: request.id,
            arrivesAt: started.rally.arrivesAt,
            rallyId: request.id,
        },
    };
}

/**
 * Reserves the leader's deployment and creates one attack on the settled target base.
 * Throws `NOT_IN_ALLIANCE`, `INVALID_RALLY_WAIT`, `UNKNOWN_BASE`, `DIFFERENT_MAP`, `ALLIED_TARGET`,
 * `TARGET_SHIELDED`, `RALLY_FULL` or the march dispatch errors.
 */
export function startBaseRally(
    pack: ContentPack,
    base: Base,
    request: RallyStart & { target: Base; allied?: boolean },
    army: Army,
    allianceId: string | null,
    now: Date
): { base: Base; rally: Rally; attack: RallyBaseAttack } {
    requireRallyStart(pack, allianceId, request.waitSeconds);
    const destination = attackDestination(pack, base, request, now);
    const target = { baseId: destination.targetBaseId, position: destination.target };
    const started = startRally(pack, endShields(pack, base, now), target, {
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
            attackerBaseId: base.id,
            arrivesAt: started.rally.arrivesAt,
            result: null,
        },
    };
}

function startRally(
    pack: ContentPack,
    base: Base,
    target: RallyTarget,
    {
        id,
        launchId,
        waitSeconds,
        army,
        allianceId,
        now,
    }: RallyStart & { army: Army; allianceId: string; now: Date }
): { base: Base; rally: Rally } {
    const origin = baseCentre(pack, base.position);
    const leg = travelSeconds(pack, origin, rallyTargetCentre(pack, target));
    const launchAt = addSeconds(now, waitSeconds);
    const arrivesAt = addSeconds(launchAt, leg);
    const sent = dispatchMarch(pack, base, rallyDestination(target, id, { id, launchAt }), army, {
        startedAt: now,
        arrivesAt,
        returnsAt: addSeconds(arrivesAt, leg),
    });

    const capacity = grantsAt(pack, base, now).rallySize;
    requireCapacity(capacity, total(army));
    const leader = deploymentOf(pack, sent, getMarch(sent, id), origin, now);
    const rally: Rally = {
        id,
        launchId,
        worldId: base.mapWorldId,
        allianceId,
        target,
        launchAt,
        arrivesAt,
        capacity,
        leader,
        joins: [],
        roster: null,
    };
    return { base: sent, rally };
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
    if (!pack.base.rallyWaitSeconds?.includes(waitSeconds)) {
        throw RallyErrors.INVALID_RALLY_WAIT("choose a wait configured in rallyWaitSeconds");
    }
}

/**
 * Reserves a march from a settled base to the leader, then to the rally's target.
 * Throws `OWN_RALLY`, `NOT_ALLIED`, `DIFFERENT_MAP` when the base isn't on the rally's map,
 * `ALREADY_JOINED`, `RALLY_NOT_GATHERING`, `RALLY_TOO_FAR`,
 * `RALLY_FULL`, `UNKNOWN_BASE` for the target itself, or the march dispatch errors.
 */
export function joinRally(
    pack: ContentPack,
    base: Base,
    rally: Rally,
    marchId: string,
    army: Army,
    allianceId: string | null,
    now: Date
): { base: Base; join: RallyDeployment } {
    if (rally.leader.baseId === base.id) {
        throw RallyErrors.OWN_RALLY();
    }
    if (rally.allianceId !== allianceId) {
        throw RallyErrors.NOT_ALLIED();
    }
    if (base.mapWorldId !== rally.worldId) {
        throw MapErrors.DIFFERENT_MAP("the rally is on another world's map");
    }
    if (rally.joins.some((join) => join.baseId === base.id)) {
        throw RallyErrors.ALREADY_JOINED();
    }
    if (now >= rally.launchAt || rally.leader.recalledAt) {
        throw RallyErrors.RALLY_NOT_GATHERING();
    }

    const { target, arrivesAt, launchAt } = rally;
    const baseTarget = "baseId" in target;
    if (baseTarget) {
        requireOtherBase(base.id, target.baseId);
    }
    const origin = baseCentre(pack, base.position);
    const reachesLeaderAt = addSeconds(now, travelSeconds(pack, origin, rally.leader.origin));
    if (reachesLeaderAt > rally.launchAt) {
        throw RallyErrors.RALLY_TOO_FAR();
    }

    const sent = dispatchMarch(
        pack,
        baseTarget ? endShields(pack, base, now) : base,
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
    const committed = rallyParticipantsAt(rally, now).reduce(
        (size, participant) => size + total(participant.army),
        0
    );
    requireCapacity(rally.capacity, committed + total(army));

    return {
        base: sent,
        join: deploymentOf(pack, sent, getMarch(sent, marchId), origin, reachesLeaderAt),
    };
}

/** Turns back a join or the whole rally. Throws `MARCH_NOT_RECALLABLE` if neither is possible. */
export function recallRally(rally: Rally, baseId: string, now: Date): Rally {
    if (now >= rally.arrivesAt || (now >= rally.launchAt && rally.leader.baseId !== baseId)) {
        throw MarchErrors.MARCH_NOT_RECALLABLE();
    }

    const caller = rallyParticipantsAt(rally, now).find((entry) => entry.baseId === baseId);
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
        targetBaseId: "baseId" in target ? target.baseId : null,
        nodeId: null,
        gather: null,
        target: target.position,
        rally,
    };
}

function deploymentOf(
    pack: ContentPack,
    base: Base,
    march: March,
    origin: Tile,
    reachesLeaderAt: Date
): RallyDeployment {
    return {
        baseId: base.id,
        marchId: march.id,
        origin,
        army: march.army,
        modifiers: march.modifiers,
        loadPercent: baseEffectPercent(pack, base, "load"),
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
