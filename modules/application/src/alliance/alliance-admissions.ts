import { randomUUID } from "node:crypto";

import {
    AllianceErrors,
    joinAlliance,
    memberJoinedReport,
    requireCooldownOver,
    requireSameWorld,
    type Alliance,
    type AllianceRepository,
    type ContentPack,
    type JoinedBy,
    type RallyRepository,
} from "@4x-engine/core";

import type { PublishingRepositories } from "../domain-event/domain-event-bus.js";
import { membershipRallyBaseIds } from "../rally/rally-locks.js";

/** A base that comes into a locked alliance, once whoever may decide it has let it in. */
export type Admission = {
    alliance: Alliance;
    baseId: string;
    joinedBy: JoinedBy;
    /** The rank it joins at, as joinAlliance takes it. */
    rankId?: string | null;
};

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
 * The bases an admission needs locked: the one that joins, and those of the outbound rallies that
 * replay it. The caller holds the alliance's lock, and locks these with its own bases, in one
 * `lockByIds`, before `admitBase`.
 */
export async function admissionLockIds(
    rallies: RallyRepository,
    alliance: Alliance,
    baseId: string,
    now: Date
): Promise<Array<string>> {
    return [baseId, ...(await membershipRallyBaseIds(rallies, alliance.id, [baseId], now))];
}

/**
 * The one way into an alliance that exists: every base that joins one comes through here, however
 * it was let in, so whatever has to happen at a join happens here. It checks that the base may be
 * a member, starts its stint, which drops its request to join and the invites it has, publishes
 * `alliance.member-joined`, and files a report to every member, the new one included, in place of
 * the one about that base's join before. The caller holds the locks of `admissionLockIds` and has
 * checked its own way in.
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
    now: Date
): Promise<Alliance> {
    await requireNoAlliance(alliances, baseId);
    requireSameWorld(alliance, (await bases.findIdentity(baseId))!.homeWorldId);
    if (joinedBy !== "request") {
        requireCooldownOver(pack, await alliances.memberships([baseId]), baseId, now);
    }

    const joined = joinAlliance(pack, alliance, baseId, now, rankId);
    await alliances.update(joined, now);
    domainEvents.publish("alliance.member-joined", { allianceId: alliance.id, baseId, at: now });

    const report = memberJoinedReport({
        reportId: randomUUID(),
        allianceId: alliance.id,
        baseId,
        joinedBy,
        at: now,
    });
    // The lock on the base that joins is the one that `replace` asks for.
    await reports.replace(
        joined.members.map((member) => member.baseId),
        report,
        "baseId"
    );

    return joined;
}
