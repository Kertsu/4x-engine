import { describe, expect, it } from "vitest";

import {
    countedSince,
    foundBase,
    heldSlots,
    parseContentPack,
    productLimitWindow,
    productsOf,
    requireReservable,
    reserveProduct,
    type ProductLimitWindow,
    type ProductReservation,
} from "../src/index.js";

const at = (iso: string) => new Date(iso);
const later = (time: Date, ms: number) => new Date(time.getTime() + ms);

const files = {
    resources: [{ id: "gems", premium: true }],
    buildings: [],
};
const product = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    reward: { resources: { gems: 10 } },
    reservationSeconds: 60,
    ...extra,
});
const products = [
    product("daily", { limit: 1, limitResets: "daily" }),
    product("weekly", { limit: 2, limitResets: "weekly" }),
    product("monthly", { limit: 1, limitResets: "monthly" }),
    product("forever", { limit: 1 }),
    product("free"),
];
/** By default a game day starts at midnight UTC and a week on Monday. */
const pack = parseContentPack({ ...files, products });
/** A game day that starts at 04:00 UTC, and a week on Sunday. */
const early = parseContentPack({
    ...files,
    products,
    time: { dayStartsAtHourUtc: 4, weekStartsOn: "sunday" },
});
const productOf = (id: string, of = pack) => of.products.find((candidate) => candidate.id === id)!;
const base = foundBase(pack, { id: "base", accountId: "account" }, at("2026-01-01T00:00:00Z"));

const reservation = (
    productId: string,
    firstReservedAt: Date,
    extra: Partial<ProductReservation> = {}
): ProductReservation => ({
    baseId: base.id,
    productId,
    firstReservedAt,
    reservedAt: firstReservedAt,
    expiresAt: later(firstReservedAt, 60_000),
    ...extra,
});

type WindowOptions = {
    of?: typeof pack;
    reservations?: Array<ProductReservation>;
    lastCountedAt?: Date | null;
};

const windowAt = (
    id: string,
    now: Date,
    { of = pack, reservations = [], lastCountedAt = null }: WindowOptions = {}
) => productLimitWindow(of, productOf(id, of), now, { reservations, lastCountedAt });

/** Reserves `id` at `now` for a base that holds `held`. */
const reserve = (id: string, held: Array<ProductReservation>, now: Date) =>
    reserveProduct(productOf(id), base.id, held, windowAt(id, now, { reservations: held }), now);

describe("limitResets on a product", () => {
    it("is optional, one of three periods, and needs a limit to boot", () => {
        expect(pack.products.map(({ limitResets }) => limitResets)).toEqual([
            "daily",
            "weekly",
            "monthly",
            undefined,
            undefined,
        ]);
        expect(() =>
            parseContentPack({ ...files, products: [product("bad", { limitResets: "daily" })] })
        ).toThrow(/limitResets needs a limit\n  → at products\[0\]\.limitResets/);
        expect(() =>
            parseContentPack({
                ...files,
                products: [product("bad", { limit: 1, limitResets: "hourly" })],
            })
        ).toThrow(/limitResets/);
    });
});

describe("the window of a product's limit", () => {
    it("is the game period at the server's time, and for life without a reset", () => {
        const now = at("2026-03-18T12:00:00Z");

        expect(windowAt("daily", now).period).toEqual({
            startsAt: at("2026-03-18T00:00:00Z"),
            endsAt: at("2026-03-19T00:00:00Z"),
        });
        expect(windowAt("forever", now)).toEqual({ at: now, period: null });
        expect(countedSince(windowAt("forever", now))).toBeNull();
        expect(countedSince(windowAt("daily", now))).toEqual(at("2026-03-18T00:00:00Z"));
    });

    it("starts again exactly at the reset, and not a millisecond before", () => {
        const borders: Array<[string, string, typeof pack]> = [
            // A week from Sunday to Monday.
            ["weekly", "2026-03-23T00:00:00Z", pack],
            // The last day of a month, and of a short one.
            ["monthly", "2026-03-01T00:00:00Z", pack],
            ["monthly", "2026-05-01T00:00:00Z", pack],
            ["daily", "2026-05-01T00:00:00Z", pack],
            // A game day that starts at 04:00 UTC, and its week on Sunday.
            ["daily", "2026-03-19T04:00:00Z", early],
            ["weekly", "2026-03-22T04:00:00Z", early],
            ["monthly", "2026-04-01T04:00:00Z", early],
        ];

        for (const [id, reset, of] of borders) {
            const resetAt = at(reset);
            const before = windowAt(id, later(resetAt, -1), { of }).period!;
            const after = windowAt(id, resetAt, { of }).period!;
            expect(before.endsAt).toEqual(resetAt);
            expect(after.startsAt).toEqual(resetAt);
        }
        // At midnight UTC it is still the day before when the day starts at 04:00.
        expect(windowAt("daily", at("2026-03-19T00:00:00Z"), { of: early }).period).toEqual({
            startsAt: at("2026-03-18T04:00:00Z"),
            endsAt: at("2026-03-19T04:00:00Z"),
        });
    });

    it("never goes back to the period that a server whose clock is ahead began", () => {
        const resetAt = at("2026-03-19T00:00:00Z");
        const behind = later(resetAt, -100);
        const ahead = later(resetAt, 5);

        const byGrant = windowAt("daily", behind, { lastCountedAt: ahead });
        expect(byGrant.at).toEqual(ahead);
        expect(countedSince(byGrant)).toEqual(resetAt);

        const byReservation = windowAt("daily", behind, {
            reservations: [reservation("daily", ahead), reservation("weekly", later(ahead, 9))],
        });
        expect(byReservation.at).toEqual(ahead);
        // Earlier times and other products change nothing.
        expect(windowAt("daily", behind, { lastCountedAt: later(behind, -1) }).at).toEqual(behind);
        // A limit for life has no period to go back to.
        expect(windowAt("forever", behind, { lastCountedAt: ahead }).at).toEqual(behind);
    });
});

describe("reserving a product whose limit resets", () => {
    const day = at("2026-03-18T12:00:00Z");

    it("refreshes the period's reservation and keeps when it was first made, also once expired", () => {
        const first = reservation("daily", day);
        const expired = later(day, 2 * 60_000);

        expect(reserve("daily", [first], expired)).toEqual({
            replaces: first,
            reservation: {
                ...first,
                reservedAt: expired,
                expiresAt: later(expired, 60_000),
            },
        });
    });

    it("makes a new one in a new period, and leaves the old one its slot of the old period", () => {
        const lastMinute = at("2026-03-18T23:59:00Z");
        const nextDay = at("2026-03-19T00:01:00Z");
        const old = reservation("daily", lastMinute, { expiresAt: at("2026-03-19T00:09:00Z") });

        expect(reserve("daily", [old], nextDay)).toEqual({
            replaces: null,
            reservation: reservation("daily", nextDay),
        });
        // In a week, both are in the same period.
        const weekly = reservation("weekly", lastMinute);
        expect(reserve("weekly", [weekly], nextDay).replaces).toEqual(weekly);
    });

    it("refreshes the newest of several", () => {
        const older = reservation("weekly", at("2026-03-10T12:00:00Z"));
        const newer = reservation("weekly", at("2026-03-16T12:00:00Z"));

        expect(reserve("weekly", [newer, older], day).replaces).toEqual(newer);
        expect(reserve("weekly", [older, newer], day).replaces).toEqual(newer);
    });

    it("refreshes a reservation that a server ahead made after the reset, on one behind", () => {
        const resetAt = at("2026-03-19T00:00:00Z");
        const ahead = reservation("daily", later(resetAt, 5));
        const behind = later(resetAt, -100);

        const change = reserve("daily", [ahead], behind);
        expect(change.replaces).toEqual(ahead);
        expect(change.reservation).toMatchObject({
            firstReservedAt: ahead.firstReservedAt,
            reservedAt: ahead.reservedAt,
            expiresAt: later(behind, 60_000),
        });
    });

    it("keeps when one for life was first made only while it's active, as before", () => {
        const first = reservation("forever", day);
        const active = later(day, 30_000);
        const expired = later(day, 60_000);

        expect(reserve("forever", [first], active).reservation.firstReservedAt).toEqual(day);
        expect(reserve("forever", [first], expired)).toEqual({
            replaces: first,
            reservation: reservation("forever", expired),
        });
    });
});

describe("slots of a limit that resets", () => {
    const now = at("2026-03-19T00:01:00Z");
    const yesterday = reservation("daily", at("2026-03-18T23:59:00Z"), {
        expiresAt: at("2026-03-19T00:09:00Z"),
    });
    const today = reservation("daily", at("2026-03-19T00:00:30Z"), {
        expiresAt: at("2026-03-19T00:05:00Z"),
    });
    const window = (reservations: Array<ProductReservation>): ProductLimitWindow =>
        windowAt("daily", now, { reservations });
    const entry = (granted: number, reservations: Array<ProductReservation>, of = now) =>
        productsOf(
            pack,
            base,
            new Map([["daily", granted]]),
            reservations,
            new Map([["daily", window(reservations)]]),
            of
        )[0];

    it("counts an active reservation of this period only, and once", () => {
        expect(heldSlots(0, [yesterday], window([yesterday]), now)).toBe(0);
        expect(heldSlots(0, [yesterday, today], window([yesterday, today]), now)).toBe(1);
        // Expired at the moment it ends.
        expect(heldSlots(0, [today], window([today]), today.expiresAt)).toBe(0);
    });

    it("shows sold out, the reset and the last active reservation of any period", () => {
        expect(entry(0, [yesterday])).toMatchObject({
            soldOut: false,
            limitResets: "daily",
            limitResetsAt: at("2026-03-20T00:00:00Z"),
            reservedUntil: yesterday.expiresAt,
        });
        expect(entry(0, [yesterday, today])).toMatchObject({
            soldOut: true,
            reservedUntil: yesterday.expiresAt,
        });
        expect(entry(1, [], now)).toMatchObject({ soldOut: true, reservedUntil: null });
        const forLife = productsOf(pack, base, new Map(), [], new Map(), now);
        expect(forLife.find(({ id }) => id === "forever")).toMatchObject({
            soldOut: false,
            limitResetsAt: null,
        });
    });

    it("stays sold out, and refuses a reservation, when receipts paid without one pass the limit", () => {
        expect(entry(3, [today])).toMatchObject({ soldOut: true });
        expect(() => requireReservable(pack, base, productOf("daily"), 3, now)).toThrow(
            expect.objectContaining({ code: "PURCHASE_LIMIT_REACHED" })
        );
        expect(() => requireReservable(pack, base, productOf("daily"), 0, now)).not.toThrow();
    });
});
