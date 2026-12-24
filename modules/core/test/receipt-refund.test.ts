import { describe, expect, it } from "vitest";

import {
    emptyProgress,
    foundBase,
    getProduct,
    giveBackReceipt,
    grantReceipt,
    noticeEffect,
    parseContentPack,
    retractReceipt,
    toldAt,
    type Base,
    type Receipt,
    type RefundRecord,
    type StoreNotice,
} from "../src/index.js";

const start = Date.UTC(2026, 0, 1);
const minute = (minutes: number) => new Date(start + minutes * 60_000);

/** The store refunds, takes that back, and refunds again; it tells of each a while later. */
const refund = { transactionId: "1", voidedAt: minute(0), signedAt: minute(10) };
const reversal = { transactionId: "1", reversedAt: minute(20) };
const secondRefund = { transactionId: "1", voidedAt: minute(25), signedAt: minute(30) };
const granted: RefundRecord = {
    status: "granted",
    voidedAt: null,
    refundToldAt: null,
    reversedAt: null,
};

/** The row after the notice, as the ledger saves it, and how it changed the goods. */
function use(record: RefundRecord, notice: StoreNotice) {
    const effect = noticeEffect(record, notice);
    const told =
        "reversedAt" in notice ? { reversedAt: toldAt(notice) } : { refundToldAt: toldAt(notice) };
    if (effect === null) {
        return { record, goods: 0 };
    }
    if (effect === "note") {
        return { record: { ...record, ...told }, goods: 0 };
    }
    return effect === "takeBack" && "voidedAt" in notice
        ? {
              record: {
                  ...record,
                  ...told,
                  status: "voided" as const,
                  voidedAt: notice.voidedAt,
              },
              goods: -1,
          }
        : {
              record: { ...record, ...told, status: "granted" as const, voidedAt: null },
              goods: 1,
          };
}

const permutations = <T>(items: Array<T>): Array<Array<T>> =>
    items.length === 0
        ? [[]]
        : items.flatMap((item, index) =>
              permutations(items.toSpliced(index, 1)).map((rest) => [item, ...rest])
          );

describe("noticeEffect", () => {
    it.each([
        ["one refund", [refund], "voided"],
        ["a refund and its reversal", [refund, reversal], "granted"],
        ["a refund after the reversal", [refund, reversal, secondRefund], "voided"],
    ] as const)("goes by what was told last of %s, in any order", (_name, notices, status) => {
        for (const listed of permutations([...notices, ...notices])) {
            let record = granted;
            let goods = 1;
            for (const notice of listed) {
                const used = use(record, notice);
                record = used.record;
                goods += used.goods;
                // Listed again at once, it changes nothing.
                expect(noticeEffect(record, notice)).toBeNull();
            }
            expect(record.status).toBe(status);
            expect(goods).toBe(status === "granted" ? 1 : 0);
        }
    });

    it("lets the reversal win when the store told of both at the same moment", () => {
        const atOnce = { ...reversal, reversedAt: refund.signedAt };
        for (const listed of permutations([refund, atOnce, refund])) {
            const { status } = listed.reduce((row, notice) => use(row, notice).record, granted);
            expect(status).toBe("granted");
        }
    });

    it("sees that a server of the version before took restored goods by an old answer", () => {
        const restored = [refund, reversal].reduce(
            (row, notice) => use(row, notice).record,
            granted
        );
        // It saves only these two.
        const voided: RefundRecord = { ...restored, status: "voided", voidedAt: refund.voidedAt };

        expect(noticeEffect(voided, refund)).toBeNull();
        expect(noticeEffect(voided, reversal)).toBe("giveBack");
        const again = { ...voided, voidedAt: secondRefund.voidedAt };
        expect(noticeEffect(again, reversal)).toBeNull();
        expect(noticeEffect(again, secondRefund)).toBe("note");
    });
});

describe("giveBackReceipt", () => {
    const pack = parseContentPack({
        resources: [
            { id: "alpha", defaultStorage: 100 },
            { id: "premium", premium: true },
        ],
        buildings: [],
        items: [{ id: "crate", effect: { type: "resources", amounts: { alpha: 10 } } }],
        products: [
            { id: "pack", reward: { resources: { alpha: 50, premium: 500 }, items: { crate: 3 } } },
        ],
        events: [
            {
                id: "spending",
                durationSeconds: 3600,
                rules: [{ on: "receipt.granted", points: 5 }],
            },
        ],
    });
    const founded = {
        ...foundBase(pack, { id: "base", accountId: "account", homeWorldId: "world" }, minute(0)),
        resources: { alpha: 0, premium: 0 },
    };
    const { base: bought, grant } = grantReceipt(
        pack,
        founded,
        getProduct(pack, "pack"),
        "fake",
        minute(0)
    );
    const receipt: Receipt = {
        ...grant,
        ...granted,
        provider: "fake",
        transactionId: "1",
        environment: "production",
        productId: "pack",
        accountId: "account",
        baseId: "base",
        grantedAt: minute(0),
        countedAt: minute(0),
        unreserved: true,
        unrecoveredItems: {},
    };
    const takeBack = (base: Base, held: Receipt) => {
        const { base: left, unrecoveredItems } = retractReceipt(base, held, {
            at: minute(1),
            unfinalizedEventPoints: [],
        });
        return { base: left, receipt: { ...held, unrecoveredItems } };
    };
    const giveBack = (voided: ReturnType<typeof takeBack>, base = voided.base) =>
        giveBackReceipt(pack, base, voided.receipt, minute(2));

    it("gives back what the void took, whatever the player had used", () => {
        const used = {
            ...bought,
            resources: { alpha: 20, premium: 100 },
            items: { crate: 1 },
        };
        const voided = takeBack(used, receipt);
        expect(voided.base.debt).toEqual({ alpha: 30, premium: 400 });

        const restored = giveBack(voided);

        expect(restored.base).toMatchObject({
            resources: used.resources,
            debt: {},
            items: used.items,
        });
        expect(restored.grant).toEqual({
            amounts: { alpha: 20, premium: 100 },
            debtPaid: { alpha: 30, premium: 400 },
            items: { crate: 3 },
            eventPoints: [],
            questProgress: [],
        });
        expect(restored.base.reports).toEqual([
            {
                id: expect.stringContaining("receipt-restored:fake:1:"),
                type: "receipt.restored",
                at: minute(2),
                read: false,
                payload: {
                    provider: "fake",
                    transactionId: "1",
                    productId: "pack",
                    reward: { resources: { alpha: 20, premium: 100 }, items: { crate: 1 } },
                    debtPaid: { alpha: 30, premium: 400 },
                },
            },
        ]);

        // The second refund takes the same again.
        const again = takeBack(restored.base, { ...receipt, ...restored.grant });
        expect(again.base).toMatchObject({ debt: { alpha: 30, premium: 400 }, items: {} });
        expect(again.receipt.unrecoveredItems).toEqual({ crate: 2 });
    });

    it("fills storage with what the player has paid of the debt since, up to its cap", () => {
        const spent = { ...bought, resources: { alpha: 0, premium: 0 } };
        const voided = takeBack(spent, receipt);
        const paid = { ...voided.base, debt: {}, resources: { alpha: 70, premium: 0 } };

        const { base, grant: held } = giveBack(voided, paid);

        expect(base.resources).toEqual({ alpha: 100, premium: 500 });
        expect(held).toMatchObject({ amounts: { alpha: 30, premium: 500 }, debtPaid: {} });
        // Only what arrived is taken by another refund.
        expect(takeBack(base, { ...receipt, ...held }).base).toMatchObject({
            resources: { alpha: 70, premium: 0 },
            debt: {},
        });
    });

    it("scores nothing", () => {
        const window = {
            id: "window",
            templateId: "spending",
            createdAt: minute(0),
            startsAt: minute(0),
            endsAt: minute(60),
        };
        const events = [emptyProgress(window)];
        const voided = takeBack(bought, receipt);

        expect(giveBack(voided, { ...voided.base, events }).base.events).toEqual(events);
    });

    it("gives nothing for items an earlier version counted that weren't the purchase's", () => {
        const voided = { ...receipt, unrecoveredItems: { crate: 4, other: 1 } };

        expect(giveBackReceipt(pack, founded, voided, minute(2)).base.items).toEqual({});
    });
});
