import { describe, expect, it } from "vitest";

import { foundBase, parseContentPack, type ContentPackFiles } from "../src/index.js";

const premium = { id: "gems", premium: true };
const files = { resources: [premium], buildings: [] } satisfies ContentPackFiles;

describe("premium resources in the pack", () => {
    it("founds a base with premium balances without default storage", () => {
        const pack = parseContentPack({
            ...files,
            resources: [
                { ...premium, starting: 5000 },
                { id: "supply", premium: false, defaultStorage: 0 },
            ],
        });
        const base = foundBase(
            pack,
            { id: "base", accountId: "account", homeWorldId: "world" },
            new Date(0)
        );

        expect(base.resources).toEqual({ gems: 5000, supply: 0 });
    });

    it("rejects default storage for a premium resource even when the cap is zero", () => {
        expect(() =>
            parseContentPack({ ...files, resources: [{ ...premium, defaultStorage: 0 }] })
        ).toThrow(/resources\[0\]\.defaultStorage/);
    });

    it("requires default storage for a non-premium resource", () => {
        expect(() => parseContentPack({ ...files, resources: [{ id: "supply" }] })).toThrow(
            /resources\[0\]\.defaultStorage/
        );
    });

    it.each(["storage", "productionPerHour"])(
        "rejects building %s for a premium resource",
        (field) => {
            expect(() =>
                parseContentPack({
                    ...files,
                    buildings: [
                        { id: "hall", levels: [{ buildSeconds: 0, [field]: { gems: 0 } }] },
                    ],
                })
            ).toThrow(`buildings[0].levels[0].${field}.gems`);
        }
    );

    it("rejects a storage grant on a research level", () => {
        expect(() =>
            parseContentPack({
                ...files,
                research: [{ id: "vault", levels: [{ researchSeconds: 0, storage: { gems: 1 } }] }],
            })
        ).toThrow(/research\[0\]\.levels\[0\]\.storage/);
    });
});
