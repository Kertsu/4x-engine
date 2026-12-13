import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parseContentPack, type ContentPack } from "@4x-engine/core";

/**
 * Reads a content pack's JSON files from `directory` and validates them. resources.json and
 * buildings.json are required; every other file is optional.
 *
 * Throws `INVALID_CONTENT_PACK` for a pack that fails validation, so a broken pack stops the boot.
 */
export function loadContentPack(directory: string): ContentPack {
    const readJson = (file: string): unknown =>
        JSON.parse(readFileSync(join(directory, file), "utf8"));
    const readOptionalJson = (file: string) =>
        existsSync(join(directory, file)) ? readJson(file) : undefined;

    return parseContentPack({
        resources: readJson("resources.json"),
        buildings: readJson("buildings.json"),
        units: readOptionalJson("units.json"),
        classDamage: readOptionalJson("classDamage.json"),
        encounters: readOptionalJson("encounters.json"),
        colony: readOptionalJson("colony.json"),
        profile: readOptionalJson("profile.json"),
        research: readOptionalJson("research.json"),
        items: readOptionalJson("items.json"),
        roles: readOptionalJson("roles.json"),
        vip: readOptionalJson("vip.json"),
        signIn: readOptionalJson("signIn.json"),
        map: readOptionalJson("map.json"),
        events: readOptionalJson("events.json"),
        quests: readOptionalJson("quests.json"),
        matches: readOptionalJson("matches.json"),
        store: readOptionalJson("store.json"),
        products: readOptionalJson("products.json"),
    });
}
