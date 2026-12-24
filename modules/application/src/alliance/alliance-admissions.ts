import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    hasRequirements,
    joinAlliance,
    membershipChangeTime,
    memberJoinedReport,
    powerOf,
    requireCooldownOver,
    requireRequirementsMet,
    requireSameWorld,
    type Alliance,
    type AllianceRepository,
    type Clock,
    type ContentPack,
    type JoinedBy,
    type Membership,
    type Repositories,
} from "@4x-engine/core";

import { settleBase } from "../base/base-settlement.js";
import type { PublishingRepositories } from "../domain-event/domain-event-bus.js";
import { lockedReplaying } from "../rally/rally-locks.js";

/** A base that comes into a locked alliance, once whoever may decide it has let it in. */
export type Admission = {
    alliance: Alliance;
    baseId: string;
    joinedBy: JoinedBy;
    /** The rank it joins at, as joinAlliance takes it. */
    rankId?: string | null;
};

/**
 * Read under the base's lock: this server's `now`, when the join counts from, and every stint of the
 * base before it. `joinedAt` is later than `now` when a server whose clock is ahead dated what the
 * join has to come after.
 */
export type AdmissionTime = { now: Date; joinedAt: Date; history: Array<Membership> };

/** Throws `ALREADY_IN_ALLIANCE` for a base in one. The caller holds the base's lock. */
export async function requireNoAlliance(
    alliances: AllianceRepository,
    baseId: string
): Promise<void> {
    if (await alliances.allianceOf(baseId)) {
        throw AllianceErrors.ALREADY_IN_ALLIANCE();
    }
}

/**
 * Locks what an admission needs in one `lockByIds`, before `admitBase`: the base that joins, the
 * bases that replay a rally which its join can alter, whichever alliance that belongs to, and
 * `alsoLock`. The caller holds the alliance's lock; null is for one that is being founded. The join
 * counts from the end of the base's last stint at the earliest (see membershipChangeTime).
 *
 * Throws `RetryWork` when another such rally was sent while the locks were taken.
 */
export async function lockForAdmission(
    { alliances, rallies, bases }: Pick<Repositories, "alliances" | "rallies" | "bases">,
    clock: Clock,
    alliance: Alliance | null,
    baseId: string,
    alsoLock: ReadonlyArray<string> = []
): Promise<AdmissionTime> {
    const change = { allianceId: alliance?.id ?? null, baseIds: [baseId], after: clock.now() };
    const plannedIds = await rallies.basesReplaying(change);
    const settledTo = await bases.lockByIds([baseId, ...alsoLock, ...plannedIds]);
    const replayingIds = await lockedReplaying(rallies, change, settledTo);
    // Whatever ends a stint of the base locks it, so none ends from here on.
    const history = await alliances.memberships([baseId]);
    const endedAt = history.flatMap(({ leftAt }) => (leftAt ? [leftAt] : []));
    const now = clock.now();

    return {
        now,
        joinedAt: membershipChangeTime(now, endedAt, settledTo, replayingIds),
        history,
    };
}

/**
 * Checks the alliance's requirements against the base as it is at `at`: settles it, throws when it
 * doesn't meet them, and saves it otherwise, so the power that others see is the one that was
 * checked. Does nothing for an alliance that requires nothing. The caller holds the base's lock and
 * has found no other reason to refuse it.
 *
 * Throws `REQUIREMENTS_NOT_MET`.
 */
export async function settleAndCheckRequirements(
    pack: ContentPack,
    repositories: Repositories,
    alliance: Alliance,
    baseId: string,
    at: Date
): Promise<void> {
    if (!hasRequirements(alliance)) {
        return;
    }

    const { bases } = repositories;
    const base = await settleBase(pack, repositories, (await bases.findById(baseId))!, at);
    requireRequirementsMet(alliance, powerOf(pack, base));

    await bases.update(base);
}

/**
 * The one way into an alliance that exists: every base that joins one comes through here, however
 * it was let in, so whatever has to happen at a join happens here. It checks that the base may be
 * a member, starts its stint, which drops its request to join and the invites it has, publishes
 * `alliance.member-joined`, and files a report to every member, the new one included, in place of
 * the one about that base's join before. The caller has taken the locks with `lockForAdmission`,
 * which returns its last argument, and has checked its own way in.
 *
 * An approval needs no cooldown check: the base can't have left an alliance while its request
 * waited, since joining or founding one drops the request. Only an open join has to meet the
 * alliance's requirements, after every other check.
 *
 * Throws `ALREADY_IN_ALLIANCE`, `WRONG_WORLD`, `ALLIANCE_COOLDOWN`, `ALLIANCE_FULL`,
 * `RANK_FULL` and `REQUIREMENTS_NOT_MET`.
 */
export async function admitBase(
    pack: ContentPack,
    repositories: PublishingRepositories,
    { alliance, baseId, joinedBy, rankId }: Admission,
    { now, joinedAt, history }: AdmissionTime
): Promise<Alliance> {
    const { alliances, bases, reports, domainEvents } = repositories;
    await requireNoAlliance(alliances, baseId);
    requireSameWorld(alliance, (await bases.findIdentity(baseId))!.homeWorldId);
    if (joinedBy !== "request") {
        requireCooldownOver(pack, history, baseId, joinedAt);
    }

    const joined = joinAlliance(pack, alliance, baseId, joinedAt, rankId);
    if (joinedBy === "open") {
        // Its stint may begin later than now, but the base is settled no further than now: what
        // reaches it in between is still on the list of arrivals, and settling can't pass that.
        await settleAndCheckRequirements(pack, repositories, alliance, baseId, now);
    }
    const dropped = await alliances.update(joined, joinedAt);
    domainEvents.publish("alliance.member-joined", {
        allianceId: alliance.id,
        baseId,
        joinedBy,
        at: joinedAt,
        ...dropped,
    });

    const report = memberJoinedReport({
        reportId: randomUUID(),
        allianceId: alliance.id,
        baseId,
        joinedBy,
        at: joinedAt,
    });
    // The alliance's lock is the one that `replace` asks for.
    await reports.replace(
        joined.members.map((member) => member.baseId),
        report,
        "baseId"
    );

    return joined;
}
