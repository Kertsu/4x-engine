import { WorldErrors, type Repositories, type World } from "@4x-engine/core";

/** Throws `UNKNOWN_WORLD` when there is no world `worldId`. */
export async function getWorld({ worlds }: Repositories, worldId: string): Promise<World> {
    const world = await worlds.findById(worldId);
    if (!world) {
        throw WorldErrors.UNKNOWN_WORLD("world not found");
    }

    return world;
}
