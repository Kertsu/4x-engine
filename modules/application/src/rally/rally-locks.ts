import type { Rally } from "@4x-engine/core";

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
