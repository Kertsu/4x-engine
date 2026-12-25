import { describe, expect, it } from "vitest";

import { parseContentPack } from "../src/index.js";

const token = (id: string) => ({
    id,
    effect: { type: "resources", amounts: { food: 1 } },
});

const warden = {
    id: "warden",
    slots: ["leader", "companion"],
    synthesize: { itemCost: { fragment: 3 } },
    duplicateItems: { fragment: 2 },
};
const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [],
    items: [token("fragment")],
    commanders: [warden, { id: "beetle", slots: ["companion"] }],
};

describe("commanders in the pack", () => {
    it("are optional, and keep their order", () => {
        expect(parseContentPack({ ...files, commanders: undefined }).commanders).toEqual([]);
        expect(parseContentPack(files).commanders).toEqual(files.commanders);
    });

    it.each([
        ["an id twice", [warden, warden], 'duplicate commander "warden"'],
        ["no slot", [{ ...warden, slots: [] }], "at least one slot"],
        ["no slots at all", [{ id: "warden" }], "commanders[0].slots"],
        ["an unknown slot", [{ ...warden, slots: ["rider"] }], "commanders[0].slots[0]"],
        ["a slot twice", [{ ...warden, slots: ["leader", "leader"] }], "named twice"],
        [
            "an unknown item to make it from",
            [{ ...warden, synthesize: { itemCost: { relic: 1 } } }],
            "commanders[0].synthesize.itemCost.relic",
        ],
        [
            "an unknown item for a second one",
            [{ ...warden, duplicateItems: { relic: 1 } }],
            "commanders[0].duplicateItems.relic",
        ],
        [
            "nothing to make it from",
            [{ ...warden, synthesize: { itemCost: {} } }],
            "at least one item",
        ],
        ["nothing for a second one", [{ ...warden, duplicateItems: {} }], "at least one item"],
        [
            "a part of an item",
            [{ ...warden, duplicateItems: { fragment: 0.5 } }],
            "commanders[0].duplicateItems.fragment",
        ],
        ["an unknown field", [{ ...warden, power: 5 }], "power"],
    ])("stop the boot with %s", (_, commanders, problem) => {
        expect(() => parseContentPack({ ...files, commanders })).toThrow(
            expect.objectContaining({
                code: "INVALID_CONTENT_PACK",
                message: expect.stringContaining(problem),
            })
        );
    });
});
