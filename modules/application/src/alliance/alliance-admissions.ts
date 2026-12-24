import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    joinAlliance,
    membershipChangeTime,
    memberJoinedReport,
    requireCooldownOver,
    requireSameWorld,
    type Alliance,
    type AllianceRepository,
    type Clock,
    type ContentPack,
    type JoinedBy,
    type Membership,
    type Repositories,
} from "@4x-engine/core";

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

/** When a join counts from, and every stint of the base before it, read under the base's lock. */
export type AdmissionTime = { joinedAt: Date; history: Array<Membership> };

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

    return {
        joinedAt: membershipChangeTime(clock.now(), endedAt, settledTo, replayingIds),
        history,
    };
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
 * waited, since joining or founding one drops the request.
 *
 * Throws `ALREADY_IN_ALLIANCE`, `WRONG_WORLD`, `ALLIANCE_COOLDOWN`, `ALLIANCE_FULL` and
 * `RANK_FULL`.
 */
export async function admitBase(
    pack: ContentPack,
    { alliances, bases, reports, domainEvents }: PublishingRepositories,
    { alliance, baseId, joinedBy, rankId }: Admission,
    { joinedAt, history }: AdmissionTime
): Promise<Alliance> {
    await requireNoAlliance(alliances, baseId);
    requireSameWorld(alliance, (await bases.findIdentity(baseId))!.homeWorldId);
    if (joinedBy !== "request") {
        requireCooldownOver(pack, history, baseId, joinedAt);
    }

    const joined = joinAlliance(pack, alliance, baseId, joinedAt, rankId);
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
