import { allianceAt, type Membership } from "../alliance/alliance.js";
import type { Army, CombatModifier } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { baseCentre, travelSeconds, type Tile } from "../map/tile.js";
import { addMilliseconds, addSeconds } from "../shared/time.js";

export type RallyDeployment = {
    baseId: string;
    marchId: string;
    origin: Tile;
    army: Army;
    modifiers: Array<CombatModifier>;
    loadPercent: number;
    startedAt: Date;
    reachesLeaderAt: Date;
    recalledAt: Date | null;
};

export type RallyTarget = { position: Tile } & (
    | { spawnId: string; encounterId: string; level: number }
    | { baseId: string }
);

export function rallyTargetCentre(pack: ContentPack, target: RallyTarget): Tile {
    return "baseId" in target ? baseCentre(pack, target.position) : target.position;
}

/** The leader's recall is the whole rally's recall; each join can also turn back independently. */
export type Rally = {
    id: string;
    /** The world whose map the rally walks on: its leader's when it started, for good. */
    worldId: string;
    allianceId: string;
    target: RallyTarget;
    launchAt: Date;
    arrivesAt: Date;
    capacity: number | null;
    leader: RallyDeployment;
    joins: Array<RallyDeployment>;
};

export type RallyReplays = {
    byId: ReadonlyMap<string, Rally>;
    memberships: Array<Membership>;
};

export type RallyStatus = {
    rallyId: string;
    leaderBaseId: string;
    phase: "gathering" | "marching";
    launchAt: Date;
    arrivesAt: Date;
    participantBaseIds: Array<string>;
};

/** The public roster while gathering or marching, with no troop details. */
export function rallyStatusAt(
    rally: Rally,
    memberships: Array<Membership>,
    at: Date
): RallyStatus | undefined {
    if (rally.arrivesAt <= at) {
        return undefined;
    }
    const participants = rallyParticipantsAt(rally, memberships, at);
    if (participants.length === 0) {
        return undefined;
    }
    return {
        rallyId: rally.id,
        leaderBaseId: rally.leader.baseId,
        phase: at < rally.launchAt ? "gathering" : "marching",
        launchAt: rally.launchAt,
        arrivesAt: rally.arrivesAt,
        participantBaseIds: participants.map(({ baseId }) => baseId),
    };
}

export function getRallyReplay(replays: RallyReplays, id: string): Rally {
    const rally = replays.byId.get(id);
    if (!rally) {
        throw new Error(`missing rally ${id} for replay`);
    }
    return rally;
}

/** The live gathering roster, or the fixed launch roster, unless recalled or cancelled by `at`. */
export function rallyParticipantsAt(
    rally: Rally,
    memberships: Array<Membership>,
    at: Date
): Array<RallyDeployment> {
    const { leader, launchAt, allianceId } = rally;
    const launched = at >= launchAt;
    const memberAtLaunch = (baseId: string) =>
        allianceAt(memberships, baseId, launchAt) === allianceId;

    if (!outAt(leader, at) || (launched && !memberAtLaunch(leader.baseId))) {
        return [];
    }

    return [
        leader,
        ...rally.joins.filter(
            (join) => outAt(join, at) && (!launched || memberAtLaunch(join.baseId))
        ),
    ];
}

/**
 * A deployment is out from the moment it is committed. One that starts after `at` was sent by a
 * server whose clock is ahead, so it counts as it stands at its start.
 */
function outAt({ startedAt, recalledAt }: RallyDeployment, at: Date): boolean {
    return !recalledAt || (at < recalledAt && startedAt < recalledAt);
}

/**
 * `now` for a change of the rally, or its landing if that has been saved for one of its
 * `participants` or its target and is later: a server whose clock is ahead saves it a little
 * early. The bases that weren't saved must end the same way, so from then on the rally has landed
 * for everybody. `settledTo` holds the moment each of its bases has been saved up to.
 */
export function rallyChangeTime(
    { target, arrivesAt }: Rally,
    participants: ReadonlyArray<RallyDeployment>,
    settledTo: ReadonlyMap<string, Date>,
    now: Date
): Date {
    const landed = [
        ...participants.map(({ baseId }) => baseId),
        ...("baseId" in target ? [target.baseId] : []),
    ].some((baseId) => (settledTo.get(baseId) ?? now) >= arrivesAt);

    return landed && arrivesAt > now ? arrivesAt : now;
}

/** The turn and return of one deployment that never reaches the target, if known at `now`. */
export function rallyTurnaround(
    pack: ContentPack,
    rally: Rally,
    memberships: Array<Membership>,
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
    const destination = rallyTargetCentre(pack, rally.target);
    const turn = {
        x: leader.origin.x + (destination.x - leader.origin.x) * progress,
        y: leader.origin.y + (destination.y - leader.origin.y) * progress,
    };
    const returnsAt =
        deployment === leader
            ? addMilliseconds(at, elapsed)
            : addSeconds(at, travelSeconds(pack, turn, deployment.origin));

    return { at, returnsAt };
}

function returnFromGathering(deployment: RallyDeployment, at: Date) {
    const travelledUntil = Math.min(at.getTime(), deployment.reachesLeaderAt.getTime());
    // A recall by a server whose clock is behind may come before the start.
    const travelledMs = Math.max(0, travelledUntil - deployment.startedAt.getTime());
    return { at, returnsAt: addMilliseconds(at, travelledMs) };
}
