import { expect, it } from "vitest";

import {
    addSeconds,
    emptyProgress,
    foundColony,
    grantsAt,
    isScoutOut,
    landScout,
    parseContentPack,
    questStatuses,
    recallScout,
    recordScoutResult,
    settle,
    startScout,
    type Colony,
    type March,
    type Reinforcement,
} from "../src/index.js";

const countScout = { on: "colony.scouted", points: 1 };
const pack = parseContentPack({
    resources: [
        { id: "wood", starting: 20, defaultStorage: 100 },
        { id: "gems", starting: 3, premium: true },
    ],
    buildings: [
        {
            id: "mill",
            startingLevel: 1,
            levels: [
                { buildSeconds: 0, productionPerHour: { wood: 17.5 }, protected: { wood: 50 } },
                { buildSeconds: 10 },
            ],
        },
    ],
    research: [
        { id: "screen", levels: [{ researchSeconds: 10, grants: { antiScout: 2 } }] },
        { id: "survey", levels: [{ researchSeconds: 10, grants: { scoutDetail: 4 } }] },
    ],
    items: [{ id: "ward", effect: { type: "perk", seconds: 60, grants: { shield: 1 } } }],
    events: [{ id: "surveys", durationSeconds: 60, rules: [countScout] }],
    quests: {
        quests: [
            {
                id: "scouting",
                reset: "none",
                steps: [{ count: countScout, target: 1, reward: { resources: { wood: 1 } } }],
            },
        ],
    },
    colony: { scoutSpeed: 5, scoutCost: { wood: 2 }, grants: { scouts: 1, marches: 1 } },
});
const now = new Date(0);
const sender: Colony = {
    ...foundColony(pack, { id: "sender", accountId: "sender" }, now),
    position: { x: 0, y: 0 },
};
const target: Colony = {
    ...foundColony(pack, { id: "target", accountId: "target" }, now),
    position: { x: 3, y: 4 },
};
const order = { id: "scout", target, scouts: [], allied: false };
const { colony: dispatched, scout } = startScout(pack, sender, order, now);
const at = scout.arrivesAt;
const later = addSeconds(at, 60);
const neutral = () => false;
const march: March = {
    id: "outbound",
    targetColonyId: "another",
    target: sender.position,
    spawnId: null,
    encounterId: null,
    level: null,
    nodeId: null,
    gather: null,
    army: { guard: 1 },
    modifiers: [],
    startedAt: now,
    arrivesAt: later,
    returnsAt: addSeconds(later, 60),
    result: null,
    returned: false,
};
const stationed: Reinforcement = {
    id: "stationed",
    senderColonyId: "ally",
    hostColonyId: target.id,
    army: { guard: 5, rider: 1 },
    modifiers: [],
    startedAt: now,
    arrivesAt: at,
    recall: null,
    returned: false,
    defences: [
        {
            attackId: "earlier-attack",
            attackerColonyId: "enemy",
            at,
            winner: "defender",
            lost: { guard: 2 },
        },
    ],
};

function targetAtArrival(): Colony {
    return settle(
        pack,
        {
            ...target,
            buildQueue: [{ buildingId: "mill", targetLevel: 2, startedAt: now, endsAt: at }],
            researchQueue: [{ researchId: "screen", targetLevel: 1, startedAt: now, endsAt: at }],
            units: { guard: 12, reserve: 20 },
            formations: [{ defends: true, army: { guard: 7 } }],
            marches: [march, { ...march, id: "home", returned: true }],
            reinforcements: [
                { ...stationed, army: { ...stationed.army } },
                { ...stationed, id: "travelling", senderColonyId: "late", arrivesAt: later },
                {
                    ...stationed,
                    id: "recalled",
                    senderColonyId: "leaving",
                    recall: { at, returnsAt: later },
                },
                {
                    ...stationed,
                    id: "outbound",
                    senderColonyId: target.id,
                    hostColonyId: "ally",
                    arrivesAt: later,
                    defences: [],
                },
            ],
        },
        at
    );
}

const basicIntel = { resources: { wood: 37.5, gems: 3 }, hasGarrison: true };
const exactGarrison = { own: { guard: 7 }, allies: { ally: { guard: 3, rider: 1 } } };

it.each([
    [1, { ...basicIntel, level: 0 }],
    [
        3,
        {
            ...basicIntel,
            level: 1,
            garrison: { guard: { min: 7, max: 13 }, rider: { min: 0, max: 2 } },
        },
    ],
    [4, { ...basicIntel, level: 2, garrison: exactGarrison }],
    [
        9,
        {
            ...basicIntel,
            level: 3,
            garrison: exactGarrison,
            buildings: { mill: 2 },
            research: { screen: 1 },
            marchesOut: 2,
        },
    ],
])(
    "filters a settled snapshot for scoutDetail %s against antiScout 2",
    (senderScoutDetail, intel) => {
        const settledTarget = targetAtArrival();
        const landed = landScout(pack, settledTarget, scout, {
            allied: neutral,
            senderScoutDetail,
        });

        expect(landed?.result).toEqual({ outcome: "scouted", intel });
        settledTarget.resources.wood = 0;
        settledTarget.buildings.mill = 1;
        settledTarget.research.screen = 0;
        settledTarget.units.guard = 0;
        settledTarget.reinforcements[0].army.guard = 0;
        expect(landed?.result).toEqual({ outcome: "scouted", intel });
    }
);

it("counts only defending units and stationed allies toward garrison presence", () => {
    const targetWithReserves = settle(pack, { ...target, units: { guard: 5 } }, at);
    expect(
        landScout(pack, targetWithReserves, scout, { allied: neutral, senderScoutDetail: 0 })
            ?.result
    ).toEqual({ outcome: "scouted", intel: { ...basicIntel, level: 0, hasGarrison: false } });
    const targetWithAlly = { ...targetWithReserves, reinforcements: [stationed] };
    expect(
        landScout(pack, targetWithAlly, scout, { allied: neutral, senderScoutDetail: 0 })?.result
    ).toMatchObject({ intel: { hasGarrison: true } });
});

function senderAtArrival(): Colony {
    const progress = emptyProgress({
        id: "window",
        templateId: "surveys",
        startsAt: at,
        endsAt: later,
        createdAt: now,
    });
    return settle(
        pack,
        {
            ...dispatched,
            researchQueue: [{ researchId: "survey", targetLevel: 1, startedAt: now, endsAt: at }],
            events: [progress],
        },
        at
    );
}

const targetReport = {
    id: scout.id,
    type: "colony.scouted",
    at,
    read: false,
    profileColonyIds: [sender.id],
    payload: { scoutId: scout.id, senderColonyId: sender.id },
};

it("reports and scores only for the sender at arrival, before the scout returns", () => {
    const settledSender = senderAtArrival();
    const targetWithEvent = { ...targetAtArrival(), events: settledSender.events };
    const landed = landScout(pack, targetWithEvent, scout, {
        allied: neutral,
        senderScoutDetail: grantsAt(pack, settledSender, at).scoutDetail,
    })!;
    const reported = recordScoutResult(pack, settledSender, scout, landed.result);

    expect(isScoutOut(scout, at)).toBe(true);
    expect(landed.colony.reports).toEqual([targetReport]);
    expect(reported.reports).toEqual([
        {
            id: scout.id,
            type: "scout.report",
            at,
            read: false,
            profileColonyIds: [target.id],
            payload: {
                scoutId: scout.id,
                targetColonyId: target.id,
                ...basicIntel,
                level: 2,
                garrison: exactGarrison,
            },
        },
    ]);
    expect(reported.events[0]).toMatchObject({ points: 1, reachedAt: at });
    expect(questStatuses(pack, reported, at)[0].steps[0]).toMatchObject({ points: 1 });
    expect(landed.colony.events[0].points).toBe(0);
    expect(questStatuses(pack, landed.colony, at)[0].steps[0]).toMatchObject({ points: 0 });
});

it.each(["shielded", "allied"] as const)(
    "blocks intel when the target becomes %s at arrival",
    (reason) => {
        const perks =
            reason === "shielded" ? [{ itemId: "ward", startedAt: at, endsAt: later }] : [];
        const settledTarget = settle(pack, { ...target, perks }, at);
        const landed = landScout(pack, settledTarget, scout, {
            allied: (from, to, checkedAt) =>
                reason === "allied" && from === sender.id && to === target.id && +checkedAt === +at,
            senderScoutDetail: 3,
        })!;
        const reported = recordScoutResult(pack, senderAtArrival(), scout, landed.result);

        expect(landed.colony.reports).toEqual([targetReport]);
        expect(reported.reports).toEqual([
            {
                id: scout.id,
                type: "scout.blocked",
                at,
                read: false,
                profileColonyIds: [target.id],
                payload: { scoutId: scout.id, targetColonyId: target.id, reason },
            },
        ]);
        expect(reported.events[0].points).toBe(0);
        expect(questStatuses(pack, reported, at)[0].steps[0]).toMatchObject({ points: 0 });
    }
);

it("ignores a shield that expires exactly at arrival", () => {
    const perks = [{ itemId: "ward", startedAt: addSeconds(at, -60), endsAt: at }];
    const settledTarget = settle(pack, { ...target, perks }, at);
    expect(
        landScout(pack, settledTarget, scout, { allied: neutral, senderScoutDetail: 0 })?.result
    ).toMatchObject({ outcome: "scouted" });
});

it("does not capture intel, notify either side, or create a scoring result after recall", () => {
    const settledTarget = targetAtArrival();
    const recalled = recallScout(scout, addSeconds(at, -1));
    expect(
        landScout(pack, settledTarget, recalled, { allied: neutral, senderScoutDetail: 3 })
    ).toBeNull();
    expect(settledTarget.reports).toEqual([]);
    expect(dispatched.reports).toEqual([]);
    expect(dispatched.resources).toEqual({ wood: 18, gems: 3 });
});
