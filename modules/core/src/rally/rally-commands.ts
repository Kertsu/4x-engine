import { AllianceErrors } from "../alliance/alliance-errors.js";
import type { Membership } from "../alliance/alliance.js";
import { getMarch, type Colony } from "../colony/colony.js";
import { grantsAt } from "../colony/grants.js";
import type { Army } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import type { RallySpawnArrival } from "../map/spawn.js";
import { colonyCentre, travelSeconds, type Tile } from "../map/tile.js";
import { dispatchMarch, spawnDestination } from "../march/march-commands.js";
import { MarchErrors, type March } from "../march/march.js";
import { total } from "../shared/amounts.js";
import { addSeconds } from "../shared/time.js";
import { RallyErrors } from "./rally-errors.js";
import { rallyParticipantsAt, type Rally, type RallyDeployment } from "./rally.js";

/**
 * Reserves the leader's deployment on a settled colony and creates its single spawn arrival.
 * Throws `NOT_IN_ALLIANCE`, `INVALID_RALLY_WAIT`, `UNKNOWN_SPAWN`, `RALLY_FULL` or the march dispatch errors.
 */
export function startSpawnRally(
    pack: ContentPack,
    colony: Colony,
    request: { id: string; spawnId: string; waitSeconds: number },
    army: Army,
    allianceId: string | null,
    now: Date
): { colony: Colony; rally: Rally; arrival: RallySpawnArrival } {
    if (!allianceId) {
        throw AllianceErrors.NOT_IN_ALLIANCE();
    }
    if (!pack.colony.rallyWaitSeconds?.includes(request.waitSeconds)) {
        throw RallyErrors.INVALID_RALLY_WAIT("choose a wait configured in rallyWaitSeconds");
    }

    const { destination } = spawnDestination(pack, request);
    const origin = colonyCentre(pack, colony.position);
    const leg = travelSeconds(pack, origin, destination.target);
    const launchAt = addSeconds(now, request.waitSeconds);
    const arrivesAt = addSeconds(launchAt, leg);
    const sent = dispatchMarch(
        pack,
        colony,
        { ...destination, rally: { id: request.id, launchAt } },
        army,
        {
            startedAt: now,
            arrivesAt,
            returnsAt: addSeconds(arrivesAt, leg),
        }
    );

    const capacity = grantsAt(pack, colony, now).rallySize;
    requireCapacity(capacity, total(army));
    const leader = deploymentOf(colony.id, getMarch(sent, request.id), origin, now);
    const rally: Rally = {
        id: request.id,
        allianceId,
        target: {
            spawnId: destination.spawnId,
            encounterId: destination.encounterId,
            level: destination.level,
            position: destination.target,
        },
        launchAt,
        arrivesAt,
        capacity,
        leader,
        joins: [],
    };
    const arrival = {
        spawnId: request.spawnId,
        marchId: request.id,
        arrivesAt,
        rallyId: request.id,
    };
    return { colony: sent, rally, arrival };
}

/**
 * Reserves a march from a settled colony to the leader, then to the rally's target.
 * Throws `OWN_RALLY`, `NOT_ALLIED`, `ALREADY_JOINED`, `RALLY_NOT_GATHERING`, `RALLY_TOO_FAR`,
 * `RALLY_FULL` or the march dispatch errors.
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

    const origin = colonyCentre(pack, colony.position);
    const reachesLeaderAt = addSeconds(now, travelSeconds(pack, origin, rally.leader.origin));
    if (reachesLeaderAt > rally.launchAt) {
        throw RallyErrors.RALLY_TOO_FAR();
    }

    const { target, arrivesAt, launchAt } = rally;
    const sent = dispatchMarch(
        pack,
        colony,
        {
            id: marchId,
            spawnId: target.spawnId,
            encounterId: target.encounterId,
            level: target.level,
            targetColonyId: null,
            nodeId: null,
            gather: null,
            target: target.position,
            rally: { id: rally.id, launchAt },
        },
        army,
        {
            startedAt: now,
            arrivesAt,
            returnsAt: addSeconds(arrivesAt, travelSeconds(pack, target.position, origin)),
        }
    );
    const committed = rallyParticipantsAt(rally, [], now).reduce(
        (size, participant) => size + total(participant.army),
        0
    );
    requireCapacity(rally.capacity, committed + total(army));

    return {
        colony: sent,
        join: deploymentOf(colony.id, getMarch(sent, marchId), origin, reachesLeaderAt),
    };
}

/** Turns back a join or the whole rally. Throws `MARCH_NOT_RECALLABLE` if neither is possible. */
export function recallRally(
    rally: Rally,
    colonyId: string,
    memberships: Membership[],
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

function deploymentOf(
    colonyId: string,
    march: March,
    origin: Tile,
    reachesLeaderAt: Date
): RallyDeployment {
    return {
        colonyId,
        marchId: march.id,
        origin,
        army: march.army,
        modifiers: march.modifiers,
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
