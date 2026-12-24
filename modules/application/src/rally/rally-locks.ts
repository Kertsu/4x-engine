import {
    RetryWork,
    type MembershipChange,
    type Rally,
    type RallyRepository,
} from "@4x-engine/core";

export function rallyReplayBaseIds({ leader, joins, target }: Rally): Array<string> {
    return [
        leader.baseId,
        ...joins.map(({ baseId }) => baseId),
        ...("baseId" in target ? [target.baseId] : []),
    ];
}

/**
 * The bases that replay `change` (see basesReplaying), all of them `locked`: read again under the
 * locks that were planned with it. Throws `RetryWork` when one isn't, because a rally or an attack
 * that involves a changing base was sent while the locks were taken. From then on the locks of the
 * changing bases, and of the alliance, keep new ones out.
 */
export async function lockedReplaying(
    rallies: RallyRepository,
    change: MembershipChange,
    locked: ReadonlyMap<string, Date>
): Promise<Array<string>> {
    const replayingIds = await rallies.basesReplaying(change);
    if (replayingIds.some((id) => !locked.has(id))) {
        throw new RetryWork();
    }

    return replayingIds;
}
