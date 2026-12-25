import { randomUUID } from "node:crypto";

import {
    alliedBy,
    compareScheduledArrivals,
    gatheringEndArrival,
    isGathering,
    isHeld,
    leaveNode,
    marchLeavesNode,
    marchReachesNode,
    nodeMarchArrival,
    recallMarch,
    settle,
    type Base,
    type ContentPack,
    type MapPoint,
    type MapPointState,
    type Membership,
    type ScheduledArrival,
    type SettleInputs,
} from "../src/index.js";

const keyOf = ({ worldId, pointId }: MapPoint) => `${worldId}/${pointId}`;

/**
 * Bases that share the nodes of their maps. It lets their marches reach nodes and be done with
 * gathering as the list of arrivals does: first to last, each with everyone in it settled to its
 * moment. `inputs` go into every settle.
 */
export class NodeScene {
    private readonly bases: Map<string, Base>;
    private readonly nodes = new Map<string, { point: MapPoint; state: MapPointState }>();
    private readonly history: Array<Membership>;
    private readonly inputs: SettleInputs;

    constructor(
        private readonly pack: ContentPack,
        bases: Array<Base>,
        {
            history = [],
            ...inputs
        }: Omit<SettleInputs, "allied"> & { history?: Array<Membership> } = {}
    ) {
        this.bases = new Map(bases.map((base) => [base.id, base]));
        this.history = history;
        this.inputs = inputs;
    }

    /** The state of a node on the map of the bases' world. */
    node(nodeId = "node-1", worldId = "world"): MapPointState | null {
        return this.nodes.get(keyOf({ worldId, pointId: `node:${nodeId}` }))?.state ?? null;
    }

    base(id: string): Base {
        return this.bases.get(id)!;
    }

    /** Adds the base, or puts it in place of what it was, such as once it sent another march. */
    put(base: Base) {
        this.bases.set(base.id, base);
    }

    /** Lets everything happen that is due by `now`, and settles every base to it. */
    runTo(now: Date): this {
        for (let next = this.nextBy(now); next; next = this.nextBy(now)) {
            this.process(next);
        }
        for (const base of this.bases.values()) {
            this.put(settle(this.pack, base, now, this.inputs));
        }
        return this;
    }

    /** Calls a march back from its node or from its way there, on foot. */
    recall(baseId: string, marchId: string, now: Date) {
        this.runTo(now);
        const base = this.base(baseId);
        const march = base.marches.find(({ id }) => id === marchId)!;
        const held = isGathering(march, now)
            ? [...this.nodes.values()].find(({ state }) => state.holder?.marchId === marchId)
            : undefined;
        if (held && isHeld(held.state)) {
            const { state, result } = leaveNode(held.state, now);
            this.nodes.set(keyOf(held.point), { ...held, state });
            this.put(recallMarch(this.pack, base, marchId, now, "walk", result));
            return;
        }
        this.put(recallMarch(this.pack, base, marchId, now, "walk"));
    }

    private nextBy(now: Date): ScheduledArrival | undefined {
        const landings = [...this.bases.values()].flatMap((base) =>
            base.marches
                .filter(({ nodeId, result, gather }) => nodeId && !result && !gather!.holds)
                .map((march) => nodeMarchArrival(base.id, march))
        );
        const ends = [...this.nodes.values()].flatMap(({ point, state }) =>
            isHeld(state) ? [gatheringEndArrival(point, state)] : []
        );
        return [...landings, ...ends]
            .filter(({ dueAt }) => dueAt <= now)
            .toSorted(compareScheduledArrivals)[0];
    }

    private process({ kind, dueAt, point, detailId, baseIds }: ScheduledArrival) {
        const state = this.nodes.get(keyOf(point!))?.state ?? null;
        const holderId = state?.holder?.baseId;
        for (const id of new Set([...baseIds, ...(holderId ? [holderId] : [])])) {
            this.put(settle(this.pack, this.base(id), dueAt, this.inputs));
        }
        const base = this.base(baseIds[0]);
        const march = base.marches.find(({ id }) => id === detailId)!;

        if (kind === "gathering-end" && isHeld(state)) {
            const left = leaveNode(state, dueAt);
            this.nodes.set(keyOf(point!), { point: point!, state: left.state });
            this.put(marchLeavesNode(base, march, left.result, dueAt));
            return;
        }

        const holderBase = holderId ? this.base(holderId) : null;
        const landing = marchReachesNode(this.pack, { base, march, holderBase }, state, {
            allied: alliedBy(this.history),
            endId: randomUUID(),
        });
        if (landing.state) {
            this.nodes.set(keyOf(point!), { point: point!, state: landing.state });
        }
        for (const changed of landing.changed) {
            this.put(changed);
        }
    }
}
