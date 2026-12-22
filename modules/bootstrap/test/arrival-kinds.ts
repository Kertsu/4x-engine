import { randomUUID } from "node:crypto";

import type { ArrivalContext, ArrivalKind } from "@4x-engine/application";
import {
    fileReport,
    scheduleArrival,
    type ArrivalPlan,
    type Base,
    type MapPoint,
    type Repositories,
} from "@4x-engine/core";

/** The report the test kind files on every base it involves. */
export const TEST_REPORT = "test.arrived";

/** The report the test kind files on every base it involves when it ends one safely. */
export const TEST_ENDED_REPORT = "test.ended";

/** A test-only kind, which a real server never knows: see testKind. */
export type TestKind = ArrivalKind & {
    /** The ids of the arrivals it applied, in the order it applied them. */
    applied: Array<string>;
    /** The ids of the arrivals it ended safely, in the order it ended them. */
    ended: Array<string>;
};

export type TestKindOptions = {
    kind?: string;
    /** Runs first, before it changes anything: to hold it in place, or to make it fail. */
    beforeApply?: (context: ArrivalContext) => Promise<void> | void;
    /** The same, before it ends one safely. */
    beforeEnd?: (context: ArrivalContext) => Promise<void> | void;
    /** Changes each base it involves besides filing its report, such as scoring a fact. */
    changeBase?: (base: Base, context: ArrivalContext) => Base;
    /** Runs last, once it has changed its bases: to add the next arrival of a chain. */
    afterApply?: (context: ArrivalContext) => Promise<void> | void;
    otherBaseIds?: ArrivalKind["otherBaseIds"];
    involvedAt?: ArrivalKind["involvedAt"];
};

/** Every base of the arrival, with a report of `type` about it, dated the arrival's time. */
function report(type: string, { arrival, bases }: ArrivalContext): Array<Base> {
    return [...bases.values()].map((base) => ({
        ...base,
        reports: fileReport(base.reports, {
            id: randomUUID(),
            type,
            at: arrival.dueAt,
            payload: { arrivalId: arrival.id },
        }),
    }));
}

/**
 * A kind for tests only. It files a report dated the arrival's time on every base it involves, and
 * notes the order it applied arrivals in. Its safe ending files another report on them.
 */
export function testKind({
    kind = "test",
    beforeApply,
    beforeEnd,
    changeBase = (base) => base,
    afterApply,
    otherBaseIds,
    involvedAt,
}: TestKindOptions = {}): TestKind {
    const applied: Array<string> = [];
    const ended: Array<string> = [];
    return {
        kind,
        applied,
        ended,
        otherBaseIds,
        involvedAt,
        async apply(context) {
            await beforeApply?.(context);
            applied.push(context.arrival.id);
            const changed = report(TEST_REPORT, context).map((base) => changeBase(base, context));
            await afterApply?.(context);

            return changed;
        },
        async end(context) {
            await beforeEnd?.(context);
            ended.push(context.arrival.id);

            return report(TEST_ENDED_REPORT, context);
        },
    };
}

/** An arrival of the test kind, with a new id unless it has one; see addArrival. */
export function testArrival(plan: Partial<ArrivalPlan> & Pick<ArrivalPlan, "dueAt">): ArrivalPlan {
    return {
        id: randomUUID(),
        kind: "test",
        stage: "base",
        baseIds: [],
        point: null,
        detailId: null,
        ...plan,
    };
}

/** Adds the arrival as a kind would: under the locks of its bases. Returns its id. */
export async function addArrival(repositories: Repositories, plan: ArrivalPlan): Promise<string> {
    const arrival = scheduleArrival(plan);
    await repositories.bases.lockByIds(arrival.baseIds);
    await repositories.arrivals.add(arrival);

    return arrival.id;
}

function keyOf({ worldId, pointId }: MapPoint): string {
    return `${worldId}/${pointId}`;
}

/**
 * Who holds which map point, as a node's holder would, kept by the test: an arrival at a point
 * involves its holders, and a holder is involved at the points it holds.
 */
export function holdings() {
    const holders = new Map<string, { point: MapPoint; baseIds: Set<string> }>();

    return {
        hold(baseId: string, point: MapPoint) {
            const held = holders.get(keyOf(point)) ?? { point, baseIds: new Set<string>() };
            held.baseIds.add(baseId);
            holders.set(keyOf(point), held);
        },
        leave(baseId: string) {
            for (const held of holders.values()) {
                held.baseIds.delete(baseId);
            }
        },
        kind: {
            otherBaseIds: async ({ point }) =>
                point ? [...(holders.get(keyOf(point))?.baseIds ?? [])] : [],
            involvedAt: async (baseIds) => ({
                points: [...holders.values()]
                    .filter((held) => baseIds.some((baseId) => held.baseIds.has(baseId)))
                    .map(({ point }) => point),
            }),
        } satisfies Pick<ArrivalKind, "otherBaseIds" | "involvedAt">,
    };
}
