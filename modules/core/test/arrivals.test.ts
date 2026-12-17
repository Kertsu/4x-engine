import { expect, it } from "vitest";

import {
    ARRIVAL_STAGES,
    compareScheduledArrivals,
    scheduleArrival,
    stageRank,
    type ArrivalStage,
    type ScheduledArrival,
} from "../src/index.js";

const at = new Date("2026-01-01T00:00:00Z");

function arrival(id: string, stage: ArrivalStage, dueAt = at): ScheduledArrival {
    return scheduleArrival({
        id,
        kind: "test",
        stage,
        dueAt,
        baseIds: [],
        point: null,
        detailId: null,
    });
}

it("lists the stages in the decided order", () => {
    expect(ARRIVAL_STAGES).toEqual([
        "rallyLaunch",
        "gatheringEnd",
        "reinforcement",
        "mapPoint",
        "base",
        "transfer",
        "scout",
    ]);
});

it("puts every earlier stage first at the same instant, whatever the ids", () => {
    for (const [index, earlier] of ARRIVAL_STAGES.entries()) {
        for (const later of ARRIVAL_STAGES.slice(index + 1)) {
            // The later stage has the lower id, so only the stage can put it second.
            const first = arrival("ffffffff-0000-4000-8000-000000000000", earlier);
            const second = arrival("00000000-0000-4000-8000-000000000000", later);

            expect(compareScheduledArrivals(first, second), `${earlier} ${later}`).toBeLessThan(0);
            expect(compareScheduledArrivals(second, first), `${later} ${earlier}`).toBeGreaterThan(
                0
            );
        }
    }
});

it("goes by time before stage, and by id within a stage", () => {
    const scout = arrival("00000000-0000-4000-8000-000000000000", "scout");
    const launchLater = arrival(
        "00000000-0000-4000-8000-000000000000",
        "rallyLaunch",
        new Date(at.getTime() + 1)
    );
    expect(compareScheduledArrivals(scout, launchLater)).toBeLessThan(0);

    const low = arrival("0a000000-0000-4000-8000-000000000000", "transfer");
    const high = arrival("0b000000-0000-4000-8000-000000000000", "transfer");
    expect(compareScheduledArrivals(low, high)).toBeLessThan(0);
    expect(compareScheduledArrivals(high, low)).toBeGreaterThan(0);
    expect(compareScheduledArrivals(low, { ...low })).toBe(0);
});

it("orders any list the same way, however it was put together", () => {
    const arrivals = Array.from({ length: 200 }, (_, index) =>
        arrival(
            crypto.randomUUID(),
            ARRIVAL_STAGES[index % ARRIVAL_STAGES.length],
            new Date(at.getTime() + (index % 3))
        )
    );
    const sorted = arrivals.toSorted(compareScheduledArrivals);

    expect(arrivals.toReversed().toSorted(compareScheduledArrivals)).toEqual(sorted);
    for (const [index, current] of sorted.entries()) {
        const next = sorted[index + 1];
        if (next) {
            expect(compareScheduledArrivals(current, next)).toBeLessThan(0);
        }
    }
});

it("saves the rank of the stage, with gaps, and the bases ascending and each once", () => {
    expect(ARRIVAL_STAGES.map(stageRank)).toEqual([10, 20, 30, 40, 50, 60, 70]);

    const scheduled = scheduleArrival({
        id: "a",
        kind: "test",
        stage: "base",
        dueAt: at,
        baseIds: ["c", "a", "b", "a"],
        point: { worldId: "w", pointId: "spawn:s" },
        detailId: "d",
    });

    expect(scheduled).toEqual({
        id: "a",
        kind: "test",
        rank: 50,
        dueAt: at,
        baseIds: ["a", "b", "c"],
        point: { worldId: "w", pointId: "spawn:s" },
        detailId: "d",
    });
});
