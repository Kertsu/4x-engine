import {
    approverIds,
    membershipChangeTime,
    RetryWork,
    type Alliance,
    type ContentPack,
    type MembershipChange,
    type Repositories,
} from "@4x-engine/core";

import type { PublishingRepositories } from "../domain-event/domain-event-bus.js";
import { lockedReplaying } from "../rally/rally-locks.js";
import { turnHome } from "../reinforcement/reinforcement-recall.js";

/**
 * Members leaving a locked alliance, as a leave, a kick or a disband removes them: the alliance as
 * it was loaded, what it becomes (null: disbanded), and the bases the change needs locked.
 */
export type Departure = {
    alliance: Alliance;
    remaining: Alliance | null;
    /**
     * The departing bases, those that replay a rally which the change can alter, a new leader,
     * both ends of every reinforcement sent by or to a departing base, and for a disband every
     * invited base.
     */
    lockIds: ReadonlyArray<string>;
    /** The bases whose invites go with a disband; none otherwise. */
    invitedIds: ReadonlyArray<string>;
    /** The reinforcements that were active when planned, to be recalled. */
    reinforcementIds: ReadonlySet<string>;
    departedIds: ReadonlyArray<string>;
    change: MembershipChange;
};

/**
 * Plans the departure that turns the locked `alliance` into `remaining`. The caller locks
 * `lockIds` with its own bases, in one `lockByIds`, before `completeDeparture`.
 */
export async function planDeparture(
    {
        allianceInvites,
        rallies,
        reinforcements,
    }: Pick<Repositories, "allianceInvites" | "rallies" | "reinforcements">,
    alliance: Alliance,
    remaining: Alliance | null,
    now: Date
): Promise<Departure> {
    const kept = new Set(remaining?.members.map((member) => member.baseId));
    const departedIds = alliance.members
        .map((member) => member.baseId)
        .filter((id) => !kept.has(id));
    const change = { allianceId: alliance.id, baseIds: departedIds, after: now };
    const planned = await reinforcements.activeInvolving(departedIds);
    const replayingIds = await rallies.basesReplaying(change);
    // The alliance's lock keeps new invites out, so these are all that go with it.
    const invitedIds = remaining ? [] : await allianceInvites.invitedBaseIds(alliance.id);

    return {
        alliance,
        remaining,
        departedIds,
        change,
        invitedIds,
        lockIds: [
            ...departedIds,
            ...replayingIds,
            ...(remaining && remaining.leaderBaseId !== alliance.leaderBaseId
                ? [remaining.leaderBaseId]
                : []),
            ...planned.flatMap(({ senderBaseId, hostBaseId }) => [senderBaseId, hostBaseId]),
            ...invitedIds,
        ],
        reinforcementIds: new Set(planned.map(({ id }) => id)),
    };
}

/**
 * Carries out a planned departure once its bases are locked: sends home every reinforcement sent
 * by or to a departing base, then saves the alliance that is left and publishes
 * `alliance.member-left` for each member who left, or removes it and publishes
 * `alliance.disbanded`. Throws `RetryWork` when a send or recall changed those reinforcements, or a
 * rally with a departing base was sent, while the locks were taken.
 *
 * `settledTo` is what `lockByIds` returned for its bases: the change is dated after what has been
 * saved for those that replay it, and for both ends of the reinforcements, and not before a
 * departing base joined (see membershipChangeTime).
 */
export async function completeDeparture(
    pack: ContentPack,
    repositories: PublishingRepositories,
    { alliance, remaining, departedIds, change, invitedIds, reinforcementIds }: Departure,
    settledTo: ReadonlyMap<string, Date>,
    now: Date
): Promise<void> {
    const { reinforcements, alliances, rallies } = repositories;
    const replayingIds = await lockedReplaying(rallies, change, settledTo);
    const active = await reinforcements.activeInvolving([...departedIds]);
    if (
        active.length !== reinforcementIds.size ||
        active.some(({ id }) => !reinforcementIds.has(id))
    ) {
        throw new RetryWork();
    }

    const joinedAt = alliance.members
        .filter(({ baseId }) => departedIds.includes(baseId))
        .map((member) => member.joinedAt);
    const at = membershipChangeTime(now, joinedAt, settledTo, [
        ...replayingIds,
        ...active.flatMap(({ senderBaseId, hostBaseId }) => [senderBaseId, hostBaseId]),
    ]);
    for (const row of active) {
        await turnHome(repositories, row, at);
    }
    if (remaining) {
        await alliances.update(remaining, at);
        for (const departedId of departedIds) {
            repositories.domainEvents.publish("alliance.member-left", {
                allianceId: alliance.id,
                baseId: departedId,
                at,
            });
        }
    } else {
        const requesterIds = await alliances.remove(alliance.id, at);
        repositories.domainEvents.publish("alliance.disbanded", {
            allianceId: alliance.id,
            at,
            memberIds: departedIds,
            approverIds: approverIds(pack, alliance),
            requesterIds,
            invitedBaseIds: invitedIds,
        });
    }
}
