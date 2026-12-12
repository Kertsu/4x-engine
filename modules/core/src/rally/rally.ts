import { allianceAt, type Membership } from "../alliance/alliance.js";
import type { Army, CombatModifier } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { travelSeconds, type Tile } from "../map/tile.js";
import { addMilliseconds, addSeconds } from "../shared/time.js";

export type RallyDeployment = {
    colonyId: string;
    marchId: string;
    origin: Tile;
    army: Army;
    modifiers: CombatModifier[];
    startedAt: Date;
    reachesLeaderAt: Date;
    recalledAt: Date | null;
};

export type RallyTarget = { spawnId: string; encounterId: string; level: number; position: Tile };

/** The leader's recall is the whole rally's recall; each join can also turn back independently. */
export type Rally = {
    id: string;
    allianceId: string;
    target: RallyTarget;
    launchAt: Date;
    arrivesAt: Date;
    capacity: number | null;
    leader: RallyDeployment;
    joins: RallyDeployment[];
};

export type RallyReplays = {
    byId: ReadonlyMap<string, Rally>;
    memberships: Membership[];
};

/** The live gathering roster, or the fixed launch roster, unless recalled or cancelled by `at`. */
export function rallyParticipantsAt(
    rally: Rally,
    memberships: Membership[],
    at: Date
): RallyDeployment[] {
    const { leader, launchAt, allianceId } = rally;
    const launched = at >= launchAt;
    const memberAtLaunch = (colonyId: string) =>
        allianceAt(memberships, colonyId, launchAt) === allianceId;

    if (!outAt(leader, at) || (launched && !memberAtLaunch(leader.colonyId))) {
        return [];
    }

    return [
        leader,
        ...rally.joins.filter(
            (join) => outAt(join, at) && (!launched || memberAtLaunch(join.colonyId))
        ),
    ];
}

function outAt(deployment: RallyDeployment, at: Date): boolean {
    return deployment.startedAt <= at && (!deployment.recalledAt || at < deployment.recalledAt);
}

/** The turn and return of one deployment that never reaches the target, if known at `now`. */
export function rallyTurnaround(
    pack: ContentPack,
    rally: Rally,
    memberships: Membership[],
    marchId: string,
    now: Date
): { at: Date; returnsAt: Date } | null {
    const { leader, launchAt } = rally;
    const deployment = [leader, ...rally.joins].find((entry) => entry.marchId === marchId);
    if (!deployment) {
        throw new Error(`missing deployment ${marchId} for rally ${rally.id}`);
    }

    const gatheringRecall = deployment.recalledAt ?? leader.recalledAt;
    if (gatheringRecall && gatheringRecall <= now && gatheringRecall < launchAt) {
        return returnFromGathering(deployment, gatheringRecall);
    }
    if (now < launchAt) {
        return null;
    }

    const launched = rallyParticipantsAt(rally, memberships, launchAt);
    if (!launched.includes(deployment)) {
        return returnFromGathering(deployment, launchAt);
    }
    const at = leader.recalledAt;
    if (!at || at > now) {
        return null;
    }

    const elapsed = at.getTime() - launchAt.getTime();
    const progress = elapsed / (rally.arrivesAt.getTime() - launchAt.getTime());
    const turn = {
        x: leader.origin.x + (rally.target.position.x - leader.origin.x) * progress,
        y: leader.origin.y + (rally.target.position.y - leader.origin.y) * progress,
    };
    const returnsAt =
        deployment === leader
            ? addMilliseconds(at, elapsed)
            : addSeconds(at, travelSeconds(pack, turn, deployment.origin));

    return { at, returnsAt };
}

function returnFromGathering(deployment: RallyDeployment, at: Date) {
    const travelledUntil = Math.min(at.getTime(), deployment.reachesLeaderAt.getTime());
    return {
        at,
        returnsAt: addMilliseconds(at, travelledUntil - deployment.startedAt.getTime()),
    };
}
