import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    carryCapacity,
    chooseRole,
    baseEffectPercent,
    DomainError,
    foundBase,
    grantsFor,
    parseContentPack,
    startMarch,
    type Base,
} from "../src/index.js";

const dir = new URL("../../../content/fixture/", import.meta.url);
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));
const files = {
    resources: load("resources.json"),
    buildings: load("buildings.json"),
    units: load("units.json"),
    encounters: load("encounters.json"),
    items: load("items.json"),
    map: load("map.json"),
    roles: load("roles.json"),
};
const pack = parseContentPack(files);
const t0 = new Date("2026-01-01T00:00:00Z");
const fresh = (): Base => foundBase(pack, { id: "c1", accountId: "a1", homeWorldId: "world" }, t0);

const code = (fn: () => unknown) => {
    try {
        fn();
    } catch (e) {
        if (e instanceof DomainError) {
            return e.code;
        }
        throw e;
    }
    return undefined;
};

const parse = (roles: Array<object>) => () => parseContentPack({ ...files, roles });

describe("roles", () => {
    it("starts without a role and picks one once", () => {
        const c = fresh();
        expect(c.role).toBeNull();
        const picked = chooseRole(pack, c, "role-a", t0);
        expect(picked.role).toBe("role-a");
        expect(code(() => chooseRole(pack, picked, "role-b", t0))).toBe("ROLE_ALREADY_CHOSEN");
        expect(code(() => chooseRole(pack, c, "nope", t0))).toBe("UNKNOWN_ROLE");
    });

    it("adds the role's grants to the base's", () => {
        const c = fresh();
        expect(grantsFor(pack, c).marches).toBe(1);
        expect(grantsFor(pack, chooseRole(pack, c, "role-a", t0)).marches).toBe(2);
    });

    it("copies the role's modifiers onto a march when it is sent", () => {
        const c = { ...chooseRole(pack, fresh(), "role-a", t0), units: { "unit-a": 1 } };
        const sent = startMarch(pack, c, { id: "m1", spawnId: "spawn-1" }, { "unit-a": 1 }, t0);
        expect(sent.marches[0].modifiers).toContainEqual({
            stat: "atk",
            percent: 50,
            when: "attacking",
        });
    });

    it("rejects duplicate roles and unknown classes", () => {
        expect(code(parse([{ id: "r" }, { id: "r" }]))).toBe("INVALID_CONTENT_PACK");
        expect(
            code(parse([{ id: "r", modifiers: [{ stat: "atk", percent: 1, class: "nope" }] }]))
        ).toBe("INVALID_CONTENT_PACK");
        expect(code(parse([{ id: "r", grants: { bogus: 1 } }]))).toBe("INVALID_CONTENT_PACK");
    });
});

describe("load", () => {
    it("sums each unit's load and applies the role's load effect", () => {
        // unit-a carries 100, unit-b 20.
        expect(carryCapacity(pack, { "unit-a": 2, "unit-b": 1 })).toBe(220);
        const raider = chooseRole(pack, fresh(), "role-a", t0);
        expect(baseEffectPercent(pack, raider, "load")).toBe(150);
        expect(baseEffectPercent(pack, fresh(), "load")).toBe(0);
        expect(carryCapacity(pack, { "unit-a": 2 }, baseEffectPercent(pack, raider, "load"))).toBe(
            500
        );
    });

    it("defaults load to 0 and rejects unknown role effects", () => {
        const units = [
            { id: "u", trainSeconds: 1, trainedIn: "storehouse", stats: { hp: 1, atk: 1 } },
        ];
        expect(
            carryCapacity(parseContentPack({ ...files, units, encounters: [], map: undefined }), {
                u: 5,
            })
        ).toBe(0);
        expect(code(parse([{ id: "r", effects: [{ type: "nope" }] }]))).toBe(
            "INVALID_CONTENT_PACK"
        );
    });
});
