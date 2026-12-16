import { randomUUID } from "node:crypto";
import { cp, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { PackIdentity } from "@4x-engine/core";

export const fixturePack = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

/** The fixture's, so that all packs of a test can run on one database. */
const PACK_ID = "fixture";

/** For services built without booting, which checks and names the pack's version. */
export const unbootedPack: PackIdentity = { packId: PACK_ID, version: "unbooted", hash: "none" };

/** A new folder with a copy of the fixture pack, for a test to change. The caller removes it. */
export async function copyFixturePack(): Promise<string> {
    return copyPack(fixturePack);
}

/** A new folder with a copy of the pack in `directory`, as a version of its own. */
export async function copyPack(directory: string): Promise<string> {
    const copy = await packFolder();
    await cp(directory, copy, { recursive: true });
    await writePackInfo(copy);

    return copy;
}

/** A new folder with a pack of only these files, such as `{ resources: [...], buildings: [] }`. */
export async function createPack(files: Record<string, unknown>): Promise<string> {
    const directory = await packFolder();
    await writePackInfo(directory);
    for (const [name, contents] of Object.entries(files)) {
        await writeFile(join(directory, `${name}.json`), JSON.stringify(contents));
    }

    return directory;
}

/** Writes a pack.json with a version no other pack has, unless `info` gives one. */
export async function writePackInfo(directory: string, info: Record<string, unknown> = {}) {
    await writeFile(
        join(directory, "pack.json"),
        JSON.stringify({ id: PACK_ID, version: randomUUID(), ...info })
    );
}

function packFolder(): Promise<string> {
    return mkdtemp(join(tmpdir(), "4x-pack-"));
}
