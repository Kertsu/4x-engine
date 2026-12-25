import { allianceAt, type Membership } from "../alliance/alliance.js";
import type { MapPoint } from "../arrival/arrival.js";
import type { Army, CombatModifier } from "../combat/combat.js";
import type { ContentPack } from "../content/content-pack.js";
import { spawnMapPoint } from "../map/spawn.js";
import { baseCentre, travelSeconds, type Tile } from "../map/tile.js";
import type { March } from "../march/march.js";
import { addMilliseconds, addSeconds, latestDate } from "../shared/time.js";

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
    /** The id of its launch on the scheduled list (see launchArrival). */
    launchId: string;
    /** The world whose map the rally walks on: its leader's when it started, for good. */
    worldId: string;
    allianceId: string;
    target: RallyTarget;
    launchAt: Date;
    arrivesAt: Date;
    capacity: number | null;
    leader: RallyDeployment;
    joins: Array<RallyDeployment>;
    /**
     * The bases that set out, the leader's among them, as the launch saved them once: nothing
     * changes them any more, and the landing reads nothing else. Empty when the rally was
     * cancelled, as its leader had left the alliance. Null until the launch is processed, and for
     * good when the leader called the rally off before.
     */
    roster: ReadonlyArray<string> | null;
};

/** What an arrival at the rally's target lists of it: the base, or the spawn's point on its map. */
export function rallyTargetPlace({ target, worldId }: Rally): {
    baseIds: ReadonlyArray<string>;
    point: MapPoint | null;
} {
    return "baseId" in target
        ? { baseIds: [target.baseId], point: null }
        : { baseIds: [], point: spawnMapPoint({ worldId, spawnId: target.spawnId }) };
}

export type RallyStatus = {
    rallyId: string;
    leaderBaseId: string;
    phase: "gathering" | "marching";
    launchAt: Date;
    arrivesAt: Date;
    participantBaseIds: Array<string>;
};

/**
 * The public roster while gathering or marching, with no troop details. A rally gathers until its
 * launch is processed, which may be a moment after `launchAt`.
 */
export function rallyStatusAt(rally: Rally, at: Date): RallyStatus | undefined {
    if (rally.arrivesAt <= at) {
        return undefined;
    }
    const participants = rallyParticipants(rally);
    if (participants.length === 0) {
        return undefined;
    }
    return {
        rallyId: rally.id,
        leaderBaseId: rally.leader.baseId,
        phase: rally.roster ? "marching" : "gathering",
        launchAt: rally.launchAt,
        arrivesAt: rally.arrivesAt,
        participantBaseIds: participants.map(({ baseId }) => baseId),
    };
}

/** The rally among those a settle was given. */
export function getRally(rallies: ReadonlyMap<string, Rally>, id: string): Rally {
    const rally = rallies.get(id);
    if (!rally) {
        throw new Error(`missing rally ${id}`);
    }
    return rally;
}

/**
 * Who is in the rally: the roster its launch saved, or whoever gathers before; nobody once its
 * leader has called it off or back. A recall or a join counts from the moment it is saved, also
 * when a server whose clock is ahead dated it later than now.
 */
export function rallyParticipants({ leader, joins, roster }: Rally): Array<RallyDeployment> {
    if (leader.recalledAt) {
        return [];
    }

    return [leader, ...joins].filter(({ baseId, recalledAt }) =>
        roster ? roster.includes(baseId) : !recalledAt
    );
}

/** Those who reach the target. Throws while its launch isn't processed, as nobody knows then. */
export function rallyLandingParticipants(rally: Rally): Array<RallyDeployment> {
    if (!rally.roster && !rally.leader.recalledAt) {
        throw new Error(`rally ${rally.id} lands before its launch is processed`);
    }
    return rallyParticipants(rally);
}

/**
 * Who sets out at `launchAt`, by `memberships`, which holds the history of everyone in the rally:
 * whoever hasn't turned back and is still in its alliance then. Nobody without the leader.
 */
export function rallyLaunchRoster(
    { leader, joins, launchAt, allianceId }: Rally,
    memberships: Array<Membership>
): Array<string> {
    const setsOut = (deployment: RallyDeployment) =>
        !deployment.recalledAt &&
        allianceAt(memberships, deployment.baseId, launchAt) === allianceId;

    return setsOut(leader) ? [leader, ...joins.filter(setsOut)].map(({ baseId }) => baseId) : [];
}

/**
 * `now` for a change of the rally, or later if a server whose clock is ahead has gone on with it:
 * its launch or its landing, once that is processed. So from then on the rally has launched, or
 * landed, for everybody. `settledTo` holds the moment each of its bases has been saved up to. One
 * that isn't in the rally yet may be past a launch that is still to come: it comes too late for it.
 */
export function rallyChangeTime(
    { launchAt, arrivesAt, roster }: Rally,
    settledTo: ReadonlyMap<string, Date>,
    now: Date
): Date {
    if (!roster) {
        const late = [...settledTo.values()].some((at) => at >= launchAt);
        return late ? latestDate(now, launchAt) : now;
    }
    const landed = roster.some((baseId) => (settledTo.get(baseId) ?? now) >= arrivesAt);

    return latestDate(now, landed ? arrivesAt : launchAt);
}

/** The turn and return of one deployment that never reaches the target, if known at `now`. */
export function rallyTurnaround(
    pack: ContentPack,
    rally: Rally,
    marchId: string,
    now: Date
): { at: Date; returnsAt: Date } | null {
    const { leader, launchAt, roster } = rally;
    const deployment = [leader, ...rally.joins].find((entry) => entry.marchId === marchId);
    if (!deployment) {
        throw new Error(`missing deployment ${marchId} for rally ${rally.id}`);
    }

    if (!roster?.includes(deployment.baseId)) {
        // Turned back by itself, left behind at the launch, or called off with the whole rally.
        const turned = deployment.recalledAt ?? (roster ? launchAt : leader.recalledAt);
        return turned && turned <= now ? returnFromGathering(deployment, turned) : null;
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

/** The march of a deployment that turned around, as rallyTurnaround says: home at `returnsAt`. */
export function turnedMarch(march: March, turn: { at: Date; returnsAt: Date }): March {
    return {
        ...march,
        arrivesAt: turn.at,
        returnsAt: turn.returnsAt,
        result: { outcome: "recalled" },
    };
}

function returnFromGathering(deployment: RallyDeployment, at: Date) {
    const travelledUntil = Math.min(at.getTime(), deployment.reachesLeaderAt.getTime());
    // A recall by a server whose clock is behind may come before the start.
    const travelledMs = Math.max(0, travelledUntil - deployment.startedAt.getTime());
    return { at, returnsAt: addMilliseconds(at, travelledMs) };
}
