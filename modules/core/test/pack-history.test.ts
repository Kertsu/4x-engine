import { expect, it } from "vitest";

import { requireBootable, type BootedPack, type PackVersion } from "../src/index.js";

function pack(version: string, changes: Partial<PackVersion> = {}): PackVersion {
    return {
        packId: "my-game",
        version,
        hash: `hash of ${version}`,
        fileHashes: { "pack.json": version, "units.json": "same" },
        idManifest: {},
        ...changes,
    };
}

/** Booted on this day of the month. */
function booted(version: string, day: number, active = false): BootedPack {
    return { ...pack(version), firstBootedAt: new Date(Date.UTC(2026, 0, day)), active };
}

const history = [booted("3", 3), booted("1", 1), booted("2", 2, true)];

const refusal = (code: string, ...parts: Array<string>) =>
    expect.objectContaining({
        code,
        message: expect.stringMatching(new RegExp([code, ...parts].join(".*"))),
    });

it("lets any pack be the first", () => {
    expect(() => requireBootable(pack("1"), [])).not.toThrow();
});

it("lets the active pack boot again", () => {
    expect(() => requireBootable(pack("2"), history)).not.toThrow();
});

it("takes a pack it has never seen for a new one, whatever its version says", () => {
    expect(() => requireBootable(pack("0.1-old"), history)).not.toThrow();
});

it("lets a pack run again that came after the active one", () => {
    expect(() => requireBootable(pack("3"), history)).not.toThrow();
});

it("refuses a pack that came before the active one", () => {
    expect(() => requireBootable(pack("1"), history)).toThrow(
        refusal("PACK_DOWNGRADE", '"1"', '"2"')
    );
});

it("refuses a pack that can't be shown to have come after the active one", () => {
    const sameMoment = [booted("1", 2), booted("2", 2, true)];

    expect(() => requireBootable(pack("1"), sameMoment)).toThrow(refusal("PACK_DOWNGRADE"));
});

it("lets an older pack run when downgrades are allowed", () => {
    expect(() => requireBootable(pack("1"), history, { allowDowngrade: true })).not.toThrow();
});

it.each(["1", "2", "3"])("refuses version %s with other files and names them", (version) => {
    const changed = pack(version, {
        hash: "other",
        fileHashes: { "pack.json": version, "units.json": "changed", "items.json": "new" },
    });

    for (const allowDowngrade of [false, true]) {
        expect(() => requireBootable(changed, history, { allowDowngrade })).toThrow(
            refusal("PACK_VERSION_REUSED", `"${version}"`, "items.json, units.json$")
        );
    }
});

it("refuses another game, even as a downgrade or with a version that was used", () => {
    for (const version of ["1", "4"]) {
        const other = pack(version, { packId: "other-game", hash: "other" });

        expect(() => requireBootable(other, history, { allowDowngrade: true })).toThrow(
            refusal("PACK_ID_MISMATCH", '"other-game"', '"my-game"')
        );
    }
});
