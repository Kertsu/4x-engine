import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
    chooseRole,
    DomainError,
    foundColony,
    grantsFor,
    parseContentPack,
    startMarch,
    type Colony,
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
const fresh = (): Colony => foundColony(pack, { id: "c1", accountId: "a1" }, t0);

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

const parse = (roles: object[]) => () => parseContentPack({ ...files, roles });

describe("roles", () => {
    it("starts without a role and picks one once", () => {
        const c = fresh();
        expect(c.role).toBeNull();
        const picked = chooseRole(pack, c, "role-a", t0);
        expect(picked.role).toBe("role-a");
        expect(code(() => chooseRole(pack, picked, "role-b", t0))).toBe("ROLE_ALREADY_CHOSEN");
        expect(code(() => chooseRole(pack, c, "nope", t0))).toBe("UNKNOWN_ROLE");
    });

    it("adds the role's grants to the colony's", () => {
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
