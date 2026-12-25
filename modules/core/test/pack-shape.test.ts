import { expect, it } from "vitest";

import { packShape, parseContentPack } from "../src/index.js";

const files = { resources: [{ id: "food", defaultStorage: 100 }], buildings: [] };
const shapeOf = (extra: object) => packShape(parseContentPack({ ...files, ...extra }));

const step = { count: { on: "unit.trained", points: 1 }, target: 1 };
const reward = { resources: { food: 1 } };

it("has the length of every append-only list", () => {
    const shape = shapeOf({
        buildings: [
            { id: "hall", levels: [{ buildSeconds: 1 }, { buildSeconds: 2 }] },
            { id: "mine", levels: [{ buildSeconds: 1 }], slots: [{}, {}, {}] },
        ],
        research: [{ id: "logistics", levels: [{ researchSeconds: 1 }] }],
        items: [{ id: "medal", effect: { type: "resources", amounts: { food: 1 } } }],
        commanders: [
            {
                id: "warden",
                slots: ["leader"],
                levels: [{ xp: 0 }, { xp: 10 }, { xp: 20 }],
                stars: [{ maxLevel: 1 }, { itemCost: { medal: 1 }, maxLevel: 3 }],
            },
            { id: "beetle", slots: ["companion"] },
        ],
        quests: {
            quests: [
                {
                    id: "daily",
                    reset: "daily",
                    steps: [
                        { ...step, reward },
                        { ...step, target: 2, reward },
                    ],
                },
            ],
        },
        signIn: { days: [{ reward }, { reward }, { reward }] },
        vip: { levels: [{ points: 0 }, { points: 10 }] },
    });

    expect(shape.listLengths).toEqual({
        "buildings.hall.levels": 2,
        "buildings.hall.slots": 1,
        "buildings.mine.levels": 1,
        "buildings.mine.slots": 3,
        "research.logistics.levels": 1,
        "commanders.warden.levels": 3,
        "commanders.warden.stars": 2,
        "commanders.beetle.levels": 1,
        "commanders.beetle.stars": 1,
        "quests.daily.steps": 2,
        "signIn.days": 3,
        "vip.levels": 2,
    });
});

it("counts a missing vip.json or signIn.json as empty lists", () => {
    expect(shapeOf({}).listLengths).toEqual({ "signIn.days": 0, "vip.levels": 0 });
});

it("fills in the defaults of time.json", () => {
    const time = { dayStartsAtHourUtc: 0, weekStartsOn: "monday" };

    expect(shapeOf({}).time).toEqual(time);
    expect(shapeOf({ time }).time).toEqual(time);
    expect(shapeOf({ time: { weekStartsOn: "sunday" } }).time).toEqual({
        ...time,
        weekStartsOn: "sunday",
    });
});
