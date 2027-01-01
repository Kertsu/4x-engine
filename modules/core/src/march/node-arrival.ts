import type { Allied } from "../alliance/alliance.js";
import { scheduleArrival, type MapPoint, type ScheduledArrival } from "../arrival/arrival.js";
import { replaceMarch, unresolvedMarch, type Base } from "../base/base.js";
import type { ContentPack } from "../content/content-pack.js";
import {
    gatheringEndsAt,
    isHeld,
    landAtNode,
    nodeMapPoint,
    type HeldNode,
    type NodeDefence,
} from "../gather/node.js";
import type { MapPointState } from "../map/map-point.js";
import { fileReport } from "../report/report.js";
import { isEmpty } from "../shared/amounts.js";
import { addMilliseconds, capTime } from "../shared/time.js";
import type { MarchResult } from "./march-result.js";
import type { March } from "./march.js";

/** The kind of a march reaching a node on the scheduled list. */
export const NODE_MARCH_ARRIVAL_KIND = "node-march";

/** The kind of a march being done with gathering at a node on the scheduled list. */
export const GATHERING_END_ARRIVAL_KIND = "gathering-end";

/** The place of the base's march to a node on the scheduled list, with the march's id. */
export function nodeMarchArrival(baseId: string, march: March): ScheduledArrival {
    return scheduleArrival({
        id: march.id,
        kind: NODE_MARCH_ARRIVAL_KIND,
        stage: "mapPoint",
        dueAt: march.arrivesAt,
        baseIds: [baseId],
        point: nodeMapPoint({ worldId: march.worldId, nodeId: march.nodeId! }),
        detailId: march.id,
    });
}

/**
 * The end of the gathering at `point` on the scheduled list, if nothing disturbs it. Each node that
 * is held has exactly one: whatever changes its holder, or what that can carry, replaces it.
 */
export function gatheringEndArrival(point: MapPoint, state: HeldNode): ScheduledArrival {
    const { endId, baseId, marchId } = state.holder;
    return scheduleArrival({
        id: endId,
        kind: GATHERING_END_ARRIVAL_KIND,
        stage: "gatheringEnd",
        dueAt: gatheringEndsAt(state),
        baseIds: [baseId],
        point,
        detailId: marchId,
    });
}

/**
 * The march of `base` reaches its node, whose state is `state`, at its arrivesAt (see landAtNode).
 * `holderBase` is the base whose march holds the node, if any. Returns what to save of the node, or
 * null when nothing changed it, and each base that changed: the visitor's march holds the node now
 * or walks home, and one that was attacked there has a report, and goes on gathering or walks home.
 */
export function marchReachesNode(
    pack: ContentPack,
    { base, march, holderBase }: { base: Base; march: March; holderBase: Base | null },
    state: MapPointState | null,
    { allied, endId }: { allied: Allied; endId: string }
): { state: MapPointState | null; changed: Array<Base> } {
    const { id: marchId, army, modifiers, arrivesAt: at } = march;
    const { loadPercent, speedPercent, losses } = march.gather!;
    const landing = landAtNode(
        pack,
        march.nodeId!,
        state,
        { marchId, baseId: base.id, army, modifiers, loadPercent, speedPercent, losses },
        { at, allied, endId }
    );
    const goesOn = (owner: Base, own: March, result: MarchResult | null) =>
        !result && isHeld(landing.state)
            ? marchHoldsNode(owner, own, landing.state)
            : marchLeavesNode(owner, own, result!, at);

    const changed = [goesOn(base, march, landing.result)];
    if (landing.defence && holderBase && isHeld(state)) {
        const holding = unresolvedMarch(holderBase, state.holder.marchId)!;
        const reported = reportMarchAttacked(holderBase, holding, landing.defence);
        changed.push(goesOn(reported, holding, landing.beaten));
    }
    return { state: landing.state, changed };
}

/** The base's march holds the node as `state` has it: it notes its losses, and when it is home. */
function marchHoldsNode(base: Base, march: March, state: HeldNode): Base {
    const { loadPercent, speedPercent } = march.gather!;
    const { losses } = state.holder;

    return replaceMarch(base, {
        ...march,
        gather: { loadPercent, speedPercent, holds: true, ...(!isEmpty(losses) && { losses }) },
        returnsAt: capTime(addMilliseconds(gatheringEndsAt(state), legMsOf(march))),
    });
}

/** The base's march leaves the node at `at` with `result`, and walks home one leg. */
export function marchLeavesNode(base: Base, march: March, result: MarchResult, at: Date): Base {
    const { loadPercent, speedPercent } = march.gather!;

    return replaceMarch(base, {
        ...march,
        gather: { loadPercent, speedPercent },
        result,
        returnsAt: addMilliseconds(at, legMsOf(march)),
    });
}

/**
 * Files the holder's `march.attacked` report for a fight its march defended on a node, dated the
 * fight. Its id is the attacker's march id.
 */
function reportMarchAttacked(base: Base, march: March, defence: NodeDefence): Base {
    const { attackerMarchId, attackerBaseId, at, result, lost } = defence;
    const reports = fileReport(base.reports, {
        id: attackerMarchId,
        type: "march.attacked",
        at,
        profileBaseIds: [attackerBaseId],
        payload: { marchId: march.id, attackerBaseId, nodeId: march.nodeId, result, lost },
    });

    return { ...base, reports };
}

function legMsOf({ startedAt, arrivesAt }: March): number {
    return arrivesAt.getTime() - startedAt.getTime();
}
