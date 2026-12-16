import type { World } from "./world.js";

/** Worlds. None is ever deleted, and a world's number never changes. */
export type WorldRepository = {
    findById(id: string): Promise<World | null>;
    /** The world with the highest number. Boot opens the first, so there always is one. */
    getNewest(): Promise<World>;
    /**
     * Adds a world. Throws `RetryWork` when another one took its number first, so the unit of work
     * starts again and numbers it after that one.
     */
    insert(world: World): Promise<void>;
};
