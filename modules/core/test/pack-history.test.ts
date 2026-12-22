import { expect, it } from "vitest";

import {
    findBootProblems,
    requireBootable,
    type BootedPack,
    type PackVersion,
} from "../src/index.js";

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

/** A pack with these ids, by file. */
const withIds = (version: string, idManifest: PackVersion["idManifest"]) =>
    pack(version, { idManifest });

/** The same, booted on this day. */
const bootedWithIds = (
    version: string,
    day: number,
    idManifest: PackVersion["idManifest"],
    active = false
): BootedPack => ({ ...booted(version, day, active), idManifest });

const messages = (...input: Parameters<typeof findBootProblems>) =>
    findBootProblems(...input).map(({ message }) => message);

const codes = (...input: Parameters<typeof findBootProblems>) =>
    findBootProblems(...input).map(({ code }) => code);

it("refuses a pack without an id of any earlier pack, and names each of them", () => {
    const earlier = [
        bootedWithIds("1", 1, { "units.json": ["scout", "archer"], "map.json": ["nodes.mine"] }),
        bootedWithIds("2", 2, { "units.json": ["scout", "guard"] }, true),
    ];
    const next = withIds("3", { "units.json": ["guard"], "items.json": ["scout"] });

    expect(messages(next, earlier)).toEqual([
        "PACK_ID_REMOVED: map.nodes.mine",
        "PACK_ID_REMOVED: units.archer",
        "PACK_ID_REMOVED: units.scout",
    ]);
    expect(() => requireBootable(next, earlier)).toThrow(
        expect.objectContaining({
            code: "PACK_ID_REMOVED",
            message:
                "PACK_ID_REMOVED: map.nodes.mine\nPACK_ID_REMOVED: units.archer\n" +
                "PACK_ID_REMOVED: units.scout",
        })
    );
    expect(messages(next, earlier, { allowIdRemoval: true })).toEqual([]);
});

it("doesn't mind an entry in another file of its kind", () => {
    const asFile = { "units.json": ["scout", "archer"] };
    const asFolder = { "units/10-foot.json": ["archer"], "units/20.json": ["scout", "guard"] };

    expect(messages(withIds("2", asFolder), [bootedWithIds("1", 1, asFile, true)])).toEqual([]);
    expect(
        messages(withIds("2", { "units/10-foot.json": ["archer"] }), [
            bootedWithIds("1", 1, asFolder, true),
        ])
    ).toEqual(["PACK_ID_REMOVED: units.guard", "PACK_ID_REMOVED: units.scout"]);
});

it("lets the active pack boot again without an id that an earlier one had", () => {
    const earlier = [
        bootedWithIds("1", 1, { "units.json": ["scout"] }),
        bootedWithIds("2", 2, { "units.json": [] }, true),
    ];

    expect(messages(withIds("2", { "units.json": [] }), earlier)).toEqual([]);
});

it("tells every problem at once, but only that one for another game", () => {
    const earlier = [
        bootedWithIds("1", 1, { "units.json": [] }),
        bootedWithIds("2", 2, { "units.json": ["scout"] }, true),
    ];
    const older = withIds("1", { "units.json": [] });

    expect(codes(older, earlier)).toEqual(["PACK_DOWNGRADE", "PACK_ID_REMOVED"]);
    expect(codes(older, earlier, { allowDowngrade: true })).toEqual(["PACK_ID_REMOVED"]);
    expect(codes(older, earlier, { allowIdRemoval: true })).toEqual(["PACK_DOWNGRADE"]);
    expect(codes({ ...older, packId: "other-game" }, earlier)).toEqual(["PACK_ID_MISMATCH"]);
});
