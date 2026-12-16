import { expect, it } from "vitest";

import {
    claimSignIn,
    foundColony,
    parseContentPack,
    questStatuses,
    signInStatus,
    type ContentPack,
} from "../src/index.js";

const files = {
    resources: [{ id: "food", defaultStorage: 100, starting: 50 }],
    buildings: [],
    vip: { levels: [{ points: 0 }, { points: 5 }], dayResetHourUtc: 4 },
};

const days = [{ reward: { resources: { food: 5 } } }, { reward: { resources: { food: 10 } } }];
const start = new Date("2026-01-01T04:00:00Z");
const found = (pack: ContentPack) =>
    foundColony(pack, { id: "colony", accountId: "account" }, start);

it("continues at the shared reset hour, not at midnight UTC", () => {
    const pack = parseContentPack({ ...files, signIn: { days } });
    const first = claimSignIn(pack, found(pack), start);
    expect(first).toMatchObject({ streak: 1, resources: { food: 5 } });

    const beforeReset = new Date("2026-01-02T03:59:59.999Z");
    expect(signInStatus(pack, first.colony.signIn, beforeReset)).toMatchObject({
        streak: 1,
        claimedToday: true,
        nextReward: days[1],
    });
    expect(() => claimSignIn(pack, first.colony, beforeReset)).toThrow(
        expect.objectContaining({ code: "ALREADY_SIGNED_IN" })
    );

    const atReset = new Date("2026-01-02T04:00:00Z");
    expect(signInStatus(pack, first.colony.signIn, atReset)).toMatchObject({
        streak: 1,
        claimedToday: false,
        nextReward: days[1],
    });
    expect(claimSignIn(pack, first.colony, atReset)).toMatchObject({
        streak: 2,
        resources: { food: 10 },
    });
});

it.each([
    [0, "2026-01-03T03:59:59.999Z", 2],
    [0, "2026-01-03T04:00:00Z", 1],
    [1, "2026-01-04T03:59:59.999Z", 2],
    [1, "2026-01-04T04:00:00Z", 1],
])("with %d grace days, claiming at %s sets streak %d", (graceDays, date, streak) => {
    const pack = parseContentPack({ ...files, signIn: { days, graceDays } });
    const first = claimSignIn(pack, found(pack), start);
    const now = new Date(date);

    expect(signInStatus(pack, first.colony.signIn, now)).toMatchObject({
        streak: streak - 1,
        claimedToday: false,
        nextReward: days[streak - 1],
    });
    expect(claimSignIn(pack, first.colony, now)).toMatchObject({ streak });
});

it.each([
    ["repeatLast", [5, 10, 10, 10]],
    ["cycle", [5, 10, 5, 10]],
])(
    "%s selects rewards without capping the streak, using midnight without VIP",
    (afterLast, rewards) => {
        const pack = parseContentPack({ ...files, vip: undefined, signIn: { days, afterLast } });
        let colony = found(pack);
        rewards.forEach((food, index) => {
            const now = index === 0 ? start : new Date(Date.UTC(2026, 0, index + 1));
            const claim = claimSignIn(pack, colony, now);
            expect(claim).toMatchObject({ streak: index + 1, resources: { food } });
            colony = claim.colony;
        });
    }
);

it("credits resources, debt, items and VIP, and scores the sign-in streak fact", () => {
    const pack = parseContentPack({
        ...files,
        items: [{ id: "food-crate", effect: { type: "resources", amounts: { food: 10 } } }],
        signIn: {
            days: [
                { reward: { resources: { food: 100 }, items: { "food-crate": 1 } }, vipPoints: 5 },
            ],
        },
        quests: {
            quests: [
                {
                    id: "streak",
                    reset: "none",
                    steps: [
                        {
                            count: {
                                on: "signIn.claimed",
                                where: { streak: { min: 2 } },
                                points: 1,
                            },
                            target: 1,
                            reward: { resources: { food: 1 } },
                        },
                    ],
                },
            ],
        },
    });
    const first = claimSignIn(pack, { ...found(pack), debt: { food: 10 } }, start);
    expect(first).toMatchObject({
        streak: 1,
        resources: { food: 50 },
        debtPaid: { food: 10 },
        items: { "food-crate": 1 },
        vipPoints: 5,
        colony: { vipPoints: 5, resources: { food: 100 }, items: { "food-crate": 1 } },
    });
    expect(first.colony.reports).toMatchObject([
        { type: "vip.levelUp", at: start, payload: { previousLevel: 0, level: 1, points: 5 } },
        { type: "signIn.claimed", at: start, payload: { streak: 1 } },
    ]);
    expect(questStatuses(pack, first.colony, start)[0].steps[0].points).toBe(0);

    const nextDay = new Date("2026-01-02T04:00:00Z");
    const second = claimSignIn(pack, first.colony, nextDay);
    expect(second.colony.reports).toHaveLength(3);
    expect(second.colony.reports.at(-1)).toMatchObject({
        type: "signIn.claimed",
        payload: { streak: 2 },
    });
    expect(questStatuses(pack, second.colony, nextDay)[0].steps[0].points).toBe(1);
});

it("shows neutral status and rejects claims without a ladder", () => {
    const pack = parseContentPack(files);
    const colony = found(pack);
    expect(signInStatus(pack, colony.signIn, start)).toEqual({
        streak: 0,
        claimedToday: false,
        nextReward: null,
    });
    expect(() => claimSignIn(pack, colony, start)).toThrow(
        expect.objectContaining({ code: "SIGN_IN_DISABLED" })
    );
});
