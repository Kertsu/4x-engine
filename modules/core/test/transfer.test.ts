import { describe, expect, it } from "vitest";

import {
    addSeconds,
    foundColony,
    isTransferInFlight,
    parseContentPack,
    startTransfer,
    type Amounts,
    type Colony,
} from "../src/index.js";

const files = {
    resources: [
        { id: "wood", baseStorage: 100, starting: 100 },
        { id: "food", baseStorage: 100, starting: 100 },
        { id: "gems", premium: true, starting: 100 },
    ],
    buildings: [
        { id: "vault", startingLevel: 1, levels: [{ buildSeconds: 0, protected: { wood: 100 } }] },
    ],
};
const pack = parseContentPack({ ...files, colony: { grants: { transfers: 1 }, transferSpeed: 5 } });
const now = new Date("2026-01-01T00:00:00Z");
const sender = {
    ...foundColony(pack, { id: "sender", accountId: "sender" }, now),
    position: { x: 0, y: 0 },
};
const receiver = {
    ...foundColony(pack, { id: "receiver", accountId: "receiver" }, now),
    position: { x: 3, y: 4 },
};
const order = { id: "shipment", receiver, allied: true, transfers: [] };

describe("dispatch", () => {
    it("debits full amounts even from protected storage, rounds tax per resource and fixes arrivals at send", () => {
        const carrier = parseContentPack({
            ...files,
            colony: { transferSpeed: 5, transferTaxPercent: 25 },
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
        const { colony, transfer } = startTransfer(
            carrier,
            { ...sender, role: "carrier" },
            order,
            resources,
            now
        );

        expect(colony.resources).toEqual({ wood: 91, food: 92, gems: 100 });
        expect(sender.resources).toEqual({ wood: 100, food: 100, gems: 100 });
        expect(transfer).toEqual({
            id: "shipment",
            fromColonyId: sender.id,
            toColonyId: receiver.id,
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
                colony: { grants: { transfers: 1 }, transferSpeed: 100, transferTaxPercent: 25 },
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
            colony: { ...pack.colony, transferTaxPercent: tax },
        });
        const wood = 9_007_199_254_740_953;
        const stocked = { ...sender, resources: { wood } };

        const sent = startTransfer(taxed, stocked, order, { wood }, now);

        expect(sent.transfer.delivered).toEqual({ wood: delivered });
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

        expect(isTransferInFlight(first.transfer, addSeconds(now, -1))).toBe(false);
        expect(isTransferInFlight(first.transfer, now)).toBe(true);
        expect(() => startTransfer(pack, first.colony, second, { wood: 1 }, now)).toThrow(
            expect.objectContaining({ code: "TOO_MANY_TRANSFERS", kind: "conflict" })
        );
        expect(isTransferInFlight(first.transfer, first.transfer.arrivesAt)).toBe(false);
        expect(
            startTransfer(pack, first.colony, second, { wood: 1 }, first.transfer.arrivesAt)
                .transfer.id
        ).toBe("second");
    });

    it("counts active perks and extra grants and enforces the combined load before tax", () => {
        const perkPack = parseContentPack({
            ...files,
            colony: { transferSpeed: 5, transferTaxPercent: 50 },
            items: [
                {
                    id: "permit",
                    effect: { type: "perk", seconds: 1, grants: { transfers: 1, transferLoad: 7 } },
                },
            ],
        });
        const expiresAt = addSeconds(now, 1);
        const permitted: Colony = {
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
            colony: { grants: { transfers: 1 }, transferSpeed: 5, transferTaxPercent: 100 },
        });
        expect(() => startTransfer(taxed, sender, order, { wood: 101 }, now)).toThrow(
            expect.objectContaining({ code: "INSUFFICIENT_RESOURCES", kind: "conflict" })
        );
    });
});
