import {
    RetryWork,
    type MembershipChange,
    type Rally,
    type RallyRepository,
} from "@4x-engine/core";

/**
 * The bases that the rally's next arrival lists, its launch or its landing on a base: whoever
 * changes or removes that holds all their locks. One that has turned back isn't among them, or what
 * it is saved up to would count for a rally that it isn't in.
 */
export function rallyBaseIds({ leader, joins, target, roster }: Rally): Array<string> {
    const joined = joins.filter(({ baseId, recalledAt }) =>
        roster ? roster.includes(baseId) : !recalledAt
    );
    return [
        leader.baseId,
        ...joined.map(({ baseId }) => baseId),
        ...("baseId" in target ? [target.baseId] : []),
    ];
}

/**
 * The bases that replay `change` (see basesReplaying), all of them `locked`: read again under the
 * locks that were planned with it. Throws `RetryWork` when one isn't, because a rally that involves
 * a changing base was sent while the locks were taken. From then on the locks of the changing
 * bases, and of the alliance, keep new ones out.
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
