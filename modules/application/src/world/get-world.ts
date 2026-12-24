import { WorldErrors, type Repositories, type World } from "@4x-engine/core";

/** Throws `UNKNOWN_WORLD` when there is no world `worldId`. */
export async function getWorld({ worlds }: Repositories, worldId: string): Promise<World> {
    const world = await worlds.findById(worldId);
    if (!world) {
        throw WorldErrors.UNKNOWN_WORLD("world not found");
    }

    return world;
}

/** Throws `UNKNOWN_WORLD` unless every world exists. */
export async function requireWorlds(
    { worlds }: Repositories,
    worldIds: ReadonlyArray<string>
): Promise<void> {
    for (const worldId of worldIds) {
        if (!(await worlds.findById(worldId))) {
            throw WorldErrors.UNKNOWN_WORLD(`unknown world "${worldId}"`);
        }
    }
}
