import { randomUUID } from "node:crypto";

import { defaultWorldName, FIRST_WORLD_NUMBER } from "@4x-engine/core";

import { WORLD_LOCK } from "../config/advisory-locks.js";
import { takeBootTurn } from "../config/boot-turn.js";
import type { Db } from "../config/database.js";
import { worlds } from "../schema.js";

/**
 * Opens World 1 at `now` on a database that has no world yet, so a game with one world never
 * opens one itself. A booting server calls it after migrating and before it serves anything.
 *
 * Servers starting together take turns, and the insert is one statement that does nothing once
 * World 1 exists. A server that dies before committing leaves nothing behind, and the next one
 * opens it.
 */
export async function openFirstWorld(db: Db, now: Date): Promise<void> {
    await takeBootTurn(db.$client, WORLD_LOCK, (connection) =>
        connection
            .insert(worlds)
            .values({
                id: randomUUID(),
                number: FIRST_WORLD_NUMBER,
                name: defaultWorldName(FIRST_WORLD_NUMBER),
                openedAt: now,
            })
            .onConflictDoNothing({ target: worlds.number })
    );
}
