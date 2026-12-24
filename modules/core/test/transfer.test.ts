import { describe, expect, it } from "vitest";

import {
    addSeconds,
    emptyProgress,
    foundBase,
    isTransferInFlight,
    landTransfer,
    parseContentPack,
    questStatuses,
    recordTransferSent,
    reportTransferReturned,
    returnTransfer,
    scaledByEffect,
    settle,
    startTransfer,
    startUpgrade,
    type Amounts,
    type Base,
    type ContentPack,
    type GrantSource,
} from "../src/index.js";

const files = {
    resources: [
        { id: "wood", defaultStorage: 100, starting: 100 },
        { id: "food", defaultStorage: 100, starting: 100 },
        { id: "gems", premium: true, starting: 100 },
    ],
    buildings: [
        { id: "vault", startingLevel: 1, levels: [{ buildSeconds: 0, protected: { wood: 100 } }] },
    ],
};
const pack = parseContentPack({ ...files, base: { grants: { transfers: 1 }, transferSpeed: 5 } });
const now = new Date("2026-01-01T00:00:00Z");
const sender = {
    ...foundBase(pack, { id: "sender", accountId: "sender", homeWorldId: "world" }, now),
    position: { x: 0, y: 0 },
};
const receiver = {
    ...foundBase(pack, { id: "receiver", accountId: "receiver", homeWorldId: "world" }, now),
    position: { x: 3, y: 4 },
};
const order = { id: "shipment", receiver, allied: true, transfers: [] };

const loadEffect = (percent: number) => [{ type: "transferLoad", percent }];
/** A dock (built) raises transferLoad 50 %, lanes research lowers it 10 %, role slow by 100 %. */
const effectPack = (grants: Record<string, number>) =>
    parseContentPack({
        ...files,
        buildings: [
            ...files.buildings,
            { id: "dock", levels: [{ buildSeconds: 0, effects: loadEffect(50) }] },
        ],
        research: [{ id: "lanes", levels: [{ researchSeconds: 0, effects: loadEffect(-10) }] }],
        roles: [{ id: "slow", effects: loadEffect(-100) }],
        base: { grants, transferSpeed: 5 },
    });
const withoutDock = { vault: [1], dock: [0] };
const sendWith = (
    effectsPack: ContentPack,
    changes: Partial<Base>,
    resources: Amounts,
    extraGrants: Array<GrantSource> = []
) =>
    startTransfer(
        effectsPack,
        { ...sender, buildings: { vault: [1], dock: [1] }, ...changes },
        { ...order, extraGrants },
        resources,
        now
    );
const tooLarge = expect.objectContaining({ code: "TRANSFER_TOO_LARGE" });
/** A pack whose role `broker` changes transferLoad by `percent`; uncapped without `grant`. */
const brokerPack = (percent: number, grant?: number) =>
    parseContentPack({
        ...files,
        roles: [{ id: "broker", effects: [{ type: "transferLoad", percent }] }],
        base: {
            grants: { transfers: 1, ...(grant !== undefined && { transferLoad: grant }) },
            transferSpeed: 5,
        },
    });
/** Sends `resources` from a sender holding the largest safe amount of each. */
const sendLarge = (largePack: ContentPack, role: string | null, resources: Amounts) =>
    startTransfer(
        largePack,
        {
            ...sender,
            role,
            resources: { wood: Number.MAX_SAFE_INTEGER, food: Number.MAX_SAFE_INTEGER },
        },
        order,
        resources,
        now
    );

describe("dispatch", () => {
    it("debits full amounts even from protected storage, rounds tax per resource and fixes arrivals at send", () => {
        const carrier = parseContentPack({
            ...files,
            base: { transferSpeed: 5, transferTaxPercent: 25 },
            roles: [
                {
                    id: "carrier",
                    grants: { transfers: 1 },
                    effects: [
                        { type: "transferTax", percent: -5 },
                        { type: "transferTax", percent: 10 },
                        { type: "transferSpeed", percent: 20 },
                        { type: "transferSpeed", percent: 20 },
                    ],
                },
            ],
        });
        const resources = { wood: 9, food: 8 };
        const { base, transfer } = startTransfer(
            carrier,
            { ...sender, role: "carrier" },
            order,
            resources,
            now
        );

        expect(base.resources).toEqual({ wood: 91, food: 92, gems: 100 });
        expect(sender.resources).toEqual({ wood: 100, food: 100, gems: 100 });
        expect(transfer).toEqual({
            id: "shipment",
            fromBaseId: sender.id,
            toBaseId: receiver.id,
            sent: { wood: 9, food: 8 },
            delivered: { wood: 7, food: 6 },
            sentAt: now,
            arrivesAt: addSeconds(now, 2572),
        });
        resources.wood = 50;
        expect(transfer.sent.wood).toBe(9);
        expect(() => startTransfer(carrier, sender, order, resources, now)).toThrow(
            expect.objectContaining({ code: "TRANSFERS_NOT_ALLOWED", kind: "forbidden" })
        );
    });

    it.each([
        { tax: -50, delivered: 10 },
        { tax: 120, delivered: 0 },
    ])(
        "clamps tax with a $tax point role effect and speed with stacked penalties",
        ({ tax, delivered }) => {
            const slow = parseContentPack({
                ...files,
                base: { grants: { transfers: 1 }, transferSpeed: 100, transferTaxPercent: 25 },
                roles: [
                    {
                        id: "carrier",
                        effects: [
                            { type: "transferTax", percent: tax },
                            { type: "transferSpeed", percent: -60 },
                            { type: "transferSpeed", percent: -50 },
                        ],
                    },
                ],
            });
            const result = startTransfer(
                slow,
                { ...sender, role: "carrier" },
                order,
                { wood: 10 },
                now
            );

            expect(result.transfer.delivered).toEqual({ wood: delivered });
            expect(result.transfer.arrivesAt).toEqual(addSeconds(now, 18_000));
        }
    );

    it.each([
        { tax: 62.5, delivered: 3_377_699_720_527_858 },
        { tax: 100, delivered: 0 },
    ])("rounds $tax percent tax down even for a large load", ({ tax, delivered }) => {
        const taxed = parseContentPack({
            ...files,
            base: { ...pack.base, transferTaxPercent: tax },
        });
        const wood = 9_007_199_254_740_953;
        const stocked = { ...sender, resources: { wood } };

        const sent = startTransfer(taxed, stocked, order, { wood }, now);

        expect(sent.transfer.delivered).toEqual({ wood: delivered });
    });

    it.each([9_007_199_254_740_953, 360_289_791_195_533, 6_751_027_051_675_943])(
        "caps a load at a large transferLoad of %d exactly, without effects",
        (grant) => {
            const granted = parseContentPack({
                ...files,
                base: { grants: { transfers: 1, transferLoad: grant }, transferSpeed: 5 },
            });

            expect(sendLarge(granted, null, { wood: grant }).transfer.sent).toEqual({
                wood: grant,
            });
            expect(() => sendLarge(granted, null, { wood: grant + 1 })).toThrow(tooLarge);
        }
    );

    it("scales a large transferLoad exactly by a decimal percent, and past the safe numbers", () => {
        // × 1.125 is 7 594 905 433 135 435.875.
        const decimal = brokerPack(12.5, 6_751_027_051_675_943);
        const cap = 7_594_905_433_135_435;
        expect(sendLarge(decimal, "broker", { wood: cap }).transfer.sent).toEqual({ wood: cap });
        expect(() => sendLarge(decimal, "broker", { wood: cap + 1 })).toThrow(tooLarge);

        // Twice the largest safe whole number: both resources at that number fit.
        const doubled = brokerPack(100, Number.MAX_SAFE_INTEGER);
        const most = { wood: Number.MAX_SAFE_INTEGER, food: Number.MAX_SAFE_INTEGER };
        expect(sendLarge(doubled, "broker", most).transfer.sent).toEqual(most);

        // The largest effects on the largest grant: a thousand of 1,000,000 %.
        const largest = parseContentPack({
            ...files,
            roles: [
                {
                    id: "broker",
                    effects: Array.from({ length: 1000 }, () => ({
                        type: "transferLoad",
                        percent: 1_000_000,
                    })),
                },
            ],
            base: {
                grants: { transfers: 1, transferLoad: Number.MAX_SAFE_INTEGER },
                transferSpeed: 5,
            },
        });
        const largestCap = scaledByEffect(
            largest,
            { ...sender, role: "broker" },
            "transferLoad",
            Number.MAX_SAFE_INTEGER
        );
        expect(largestCap).toBe(Number((BigInt(Number.MAX_SAFE_INTEGER) * 1_000_000_100n) / 100n));
        expect(sendLarge(largest, "broker", most).transfer.sent).toEqual(most);

        // Uncapped stays uncapped, whatever the effects.
        const uncapped = brokerPack(-100);
        expect(sendLarge(uncapped, "broker", most).transfer.sent).toEqual(most);
    });

    it("counts only outgoing shipments in flight, freeing a slot exactly at arrival", () => {
        const incoming = startTransfer(
            pack,
            receiver,
            { ...order, id: "incoming", receiver: sender },
            { wood: 1 },
            now
        ).transfer;
        const first = startTransfer(
            pack,
            sender,
            { ...order, transfers: [incoming] },
            { wood: 1 },
            now
        );
        const second = { ...order, id: "second", transfers: [incoming, first.transfer] };

        // Sent by a server whose clock is ahead of this one's.
        expect(isTransferInFlight(first.transfer, addSeconds(now, -1))).toBe(true);
        expect(isTransferInFlight(first.transfer, now)).toBe(true);
        expect(() => startTransfer(pack, first.base, second, { wood: 1 }, now)).toThrow(
            expect.objectContaining({ code: "TOO_MANY_TRANSFERS", kind: "conflict" })
        );
        expect(isTransferInFlight(first.transfer, first.transfer.arrivesAt)).toBe(false);
        expect(
            startTransfer(pack, first.base, second, { wood: 1 }, first.transfer.arrivesAt).transfer
                .id
        ).toBe("second");
    });

    it("counts active perks and extra grants and enforces the combined load before tax", () => {
        const perkPack = parseContentPack({
            ...files,
            base: { transferSpeed: 5, transferTaxPercent: 50 },
            items: [
                {
                    id: "permit",
                    effect: { type: "perk", seconds: 1, grants: { transfers: 1, transferLoad: 7 } },
                },
            ],
        });
        const expiresAt = addSeconds(now, 1);
        const permitted: Base = {
            ...sender,
            perks: [{ itemId: "permit", startedAt: now, endsAt: expiresAt }],
        };
        const extra = { ...order, extraGrants: [{ transferLoad: 3 }] };

        expect(
            startTransfer(perkPack, permitted, extra, { wood: 5, food: 5 }, now).transfer.delivered
        ).toEqual({ wood: 3, food: 3 });
        expect(() => startTransfer(perkPack, permitted, extra, { wood: 5, food: 6 }, now)).toThrow(
            expect.objectContaining({ code: "TRANSFER_TOO_LARGE", kind: "invalid" })
        );
        expect(() => startTransfer(perkPack, permitted, extra, { wood: 1 }, expiresAt)).toThrow(
            expect.objectContaining({ code: "TRANSFERS_NOT_ALLOWED", kind: "forbidden" })
        );
        expect(
            startTransfer(
                perkPack,
                sender,
                { ...order, extraGrants: [{ transfers: 1 }] },
                { wood: 1 },
                now
            ).transfer.sent
        ).toEqual({ wood: 1 });
    });

    it("scales the summed transferLoad with the sender's effects, rounded down", () => {
        const capped = effectPack({ transfers: 1, transferLoad: 7 });
        // 7 × 1.5 is 10.5.
        expect(sendWith(capped, {}, { wood: 10 }).transfer.sent).toEqual({ wood: 10 });
        expect(() => sendWith(capped, {}, { wood: 11 })).toThrow(tooLarge);
        expect(() => sendWith(capped, { buildings: withoutDock }, { wood: 8 })).toThrow(tooLarge);
        // The grants are summed first: (7 + 3) × 1.4 is 14.
        const extra = [{ transferLoad: 3 }];
        const researched = { research: { lanes: 1 } };
        expect(sendWith(capped, researched, { wood: 14 }, extra).transfer.sent).toEqual({
            wood: 14,
        });
        expect(() => sendWith(capped, researched, { wood: 15 }, extra)).toThrow(tooLarge);
        // -100 % and below leave no load at all.
        const slow = { role: "slow", buildings: withoutDock };
        expect(() => sendWith(capped, slow, { wood: 1 })).toThrow(tooLarge);
        expect(() => sendWith(capped, { ...slow, ...researched }, { wood: 1 })).toThrow(tooLarge);
    });

    it("leaves an uncapped transferLoad uncapped and an explicit 0 at 0", () => {
        const slow = { role: "slow", buildings: withoutDock };
        const uncapped = effectPack({ transfers: 1 });
        expect(sendWith(uncapped, slow, { wood: 100 }).transfer.sent).toEqual({ wood: 100 });
        expect(sendWith(uncapped, {}, { wood: 100 }).transfer.sent).toEqual({ wood: 100 });

        const closed = effectPack({ transfers: 1, transferLoad: 0 });
        expect(() => sendWith(closed, {}, { wood: 1 })).toThrow(tooLarge);
    });

    it("rejects self-transfers and dispatch outside the current alliance", () => {
        expect(() =>
            startTransfer(pack, sender, { ...order, receiver: sender }, { wood: 1 }, now)
        ).toThrow(expect.objectContaining({ code: "CANNOT_TRANSFER_TO_SELF", kind: "invalid" }));
        expect(() =>
            startTransfer(pack, sender, { ...order, allied: false }, { wood: 1 }, now)
        ).toThrow(expect.objectContaining({ code: "NOT_SAME_ALLIANCE", kind: "conflict" }));
    });

    it.each<Amounts>([{}, { wood: 0 }, { wood: -2 }, { wood: 1.5 }, { wood: Infinity }])(
        "rejects invalid loads %j",
        (resources) => {
            expect(() => startTransfer(pack, sender, order, resources, now)).toThrow(
                expect.objectContaining({ code: "INVALID_TRANSFER_RESOURCES", kind: "invalid" })
            );
        }
    );

    it.each<Amounts>([{ gems: 1 }, { unknown: 1 }])(
        "rejects non-regular resources %j",
        (resources) => {
            expect(() => startTransfer(pack, sender, order, resources, now)).toThrow(
                expect.objectContaining({ code: "RESOURCE_NOT_TRANSFERABLE", kind: "invalid" })
            );
        }
    );

    it("checks the sender can pay the gross load, not the post-tax amount", () => {
        const taxed = parseContentPack({
            ...files,
            base: { grants: { transfers: 1 }, transferSpeed: 5, transferTaxPercent: 100 },
        });
        expect(() => startTransfer(taxed, sender, order, { wood: 101 }, now)).toThrow(
            expect.objectContaining({ code: "INSUFFICIENT_RESOURCES", kind: "conflict" })
        );
    });
});

describe("landing", () => {
    it("uses the storage at arrival, also one that is finished at that moment", () => {
        const storage = parseContentPack({
            ...files,
            base: pack.base,
            buildings: [
                { id: "storehouse", levels: [{ buildSeconds: 2, storage: { wood: 100 } }] },
            ],
        });
        const building = startUpgrade(
            storage,
            receiver,
            { id: "job", buildingId: "storehouse" },
            now
        );
        const sent = startTransfer(storage, sender, order, { wood: 10 }, now).transfer;
        const first = { ...sent, arrivesAt: addSeconds(now, 1) };
        const second = { ...sent, id: "second", arrivesAt: addSeconds(now, 2) };

        const landed = landTransfer(storage, settle(storage, building, first.arrivesAt), first);
        expect(landed.resources.wood).toBe(100);
        expect(landed.reports.map(({ id }) => id)).toEqual([first.id]);

        const finished = landTransfer(storage, settle(storage, landed, second.arrivesAt), second);
        expect(finished.resources.wood).toBe(110);
        expect(finished.reports.map(({ id }) => id)).toEqual([first.id, second.id]);
    });

    const count = { on: "resource.transferred", points: 1 };
    const scoringFiles = {
        ...files,
        events: [
            {
                id: "shipping",
                durationSeconds: 60,
                rules: [{ ...count, points: { per: "amount", points: 1 } }],
            },
        ],
        quests: {
            quests: [
                {
                    id: "shipments",
                    reset: "none",
                    steps: [
                        { count, target: 2, reward: { resources: { wood: 1 } } },
                        {
                            count: { ...count, where: { resourceId: "wood" } },
                            target: 1,
                            reward: { resources: { wood: 1 } },
                        },
                    ],
                },
            ],
        },
    };

    it("credits storage at arrival after members leave, reports post-tax cargo and scores the sender", () => {
        const scoring = parseContentPack({
            ...scoringFiles,
            base: { ...pack.base, transferTaxPercent: 50 },
        });
        const { base: debited, transfer } = startTransfer(
            scoring,
            sender,
            order,
            { wood: 20, food: 20 },
            now
        );
        const startsAt = transfer.arrivesAt;
        const progress = emptyProgress({
            id: "window",
            templateId: "shipping",
            startsAt,
            endsAt: addSeconds(startsAt, 60),
            createdAt: now,
            worldIds: null,
        });
        const departure = addSeconds(now, 10);
        const receiverAtArrival: Base = {
            ...receiver,
            resourcesAt: startsAt,
            resources: { wood: 98, food: 92, gems: 100 },
            debt: { wood: 3 },
            events: [progress],
            memberships: [
                {
                    baseId: receiver.id,
                    allianceId: "old",
                    joinedAt: addSeconds(now, -1),
                    leftAt: departure,
                },
            ],
        };
        const senderAtArrival: Base = {
            ...debited,
            resourcesAt: startsAt,
            events: [progress],
            memberships: [
                {
                    baseId: sender.id,
                    allianceId: "old",
                    joinedAt: addSeconds(now, -1),
                    leftAt: departure,
                },
                { baseId: sender.id, allianceId: "new", joinedAt: departure, leftAt: null },
            ],
        };

        const landed = landTransfer(scoring, receiverAtArrival, transfer);
        const reported = recordTransferSent(scoring, senderAtArrival, transfer);

        expect(landed.resources).toEqual({ wood: 100, food: 100, gems: 100 });
        expect(landed.debt).toEqual({});
        expect(receiverAtArrival.resources.wood).toBe(98);
        expect(reported.resources).toEqual({ wood: 80, food: 80, gems: 100 });
        const report = {
            id: transfer.id,
            at: startsAt,
            read: false,
            payload: {
                transferId: transfer.id,
                fromBaseId: sender.id,
                toBaseId: receiver.id,
                delivered: { wood: 10, food: 10 },
            },
        };
        expect(landed.reports).toEqual([{ ...report, type: "transfer.received" }]);
        expect(reported.reports).toEqual([{ ...report, type: "transfer.sent" }]);
        expect(landed.events[0].points).toBe(0);
        expect(reported.events[0]).toMatchObject({
            points: 20,
            reachedAt: startsAt,
            alliancePoints: { new: 20 },
        });
        expect(questStatuses(scoring, reported, startsAt)[0].steps).toMatchObject([
            { points: 2, reached: true },
            { points: 1, reached: true },
        ]);
    });

    it("still reports a fully taxed shipment but awards no per-resource quest points", () => {
        const taxed = parseContentPack({
            ...scoringFiles,
            base: { ...pack.base, transferTaxPercent: 100 },
        });
        const { base, transfer } = startTransfer(taxed, sender, order, { wood: 10 }, now);
        const landed = landTransfer(
            taxed,
            { ...receiver, resourcesAt: transfer.arrivesAt },
            transfer
        );
        const reported = recordTransferSent(
            taxed,
            { ...base, resourcesAt: transfer.arrivesAt },
            transfer
        );

        expect(landed.resources).toEqual(receiver.resources);
        expect(landed.reports[0].payload.delivered).toEqual({ wood: 0 });
        expect(reported.reports[0].payload.delivered).toEqual({ wood: 0 });
        expect(questStatuses(taxed, reported, transfer.arrivesAt)[0].steps).toMatchObject([
            { points: 0 },
            { points: 0 },
        ]);
    });
});

describe("going back", () => {
    it("gives the sender the full load, tax included, above a full storage and after its debt", () => {
        const taxed = parseContentPack({
            ...files,
            base: { ...pack.base, transferTaxPercent: 50 },
        });
        const load = { wood: 20, food: 20 };
        const { base, transfer } = startTransfer(taxed, sender, order, load, now);
        expect(transfer.delivered).toEqual({ wood: 10, food: 10 });
        const refilled: Base = {
            ...base,
            resourcesAt: transfer.arrivesAt,
            resources: { wood: 100, food: 0 },
            debt: { food: 5 },
        };

        const returned = returnTransfer(refilled, transfer);

        expect(returned.resources).toEqual({ wood: 120, food: 15 });
        expect(returned.debt).toEqual({});
        expect(returned.reports).toEqual([
            {
                id: transfer.id,
                type: "transfer.returned",
                at: transfer.arrivesAt,
                read: false,
                payload: {
                    transferId: transfer.id,
                    fromBaseId: sender.id,
                    toBaseId: receiver.id,
                    returned: load,
                },
            },
        ]);
        expect(returned.analytics).toEqual([]);
        // What is above the cap stays: production stops, and nothing is thrown away.
        const later = settle(taxed, returned, addSeconds(transfer.arrivesAt, 3600));
        expect(later.resources.wood).toBe(120);
    });

    it("tells the receiver, whose goods stay as they are", () => {
        const { transfer } = startTransfer(pack, sender, order, { wood: 10 }, now);

        const told = reportTransferReturned(receiver, transfer);

        expect(told).toEqual({ ...receiver, reports: [expect.any(Object)] });
        expect(told.reports).toMatchObject([
            {
                type: "transfer.returned",
                at: transfer.arrivesAt,
                payload: { returned: { wood: 10 } },
            },
        ]);
    });
});
