/**
 * A game world: what players may know as a server, zone or kingdom. Every base belongs to exactly
 * one, its home world, for good. `number` counts worlds in the order they opened, from 1, and
 * `openedAt` never changes.
 */
export type World = { id: string; number: number; name: string; openedAt: Date };

/** The number of the world a new database opens by itself. */
export const FIRST_WORLD_NUMBER = 1;

/** The name of a world an operator opens without naming it: `World <number>`. */
export function defaultWorldName(number: number): string {
    return `World ${number}`;
}

/** The world after `newest`, opened at `now`: named `name`, or after its number. */
export function openWorld(id: string, newest: World, name: string | undefined, now: Date): World {
    const number = newest.number + 1;

    return { id, number, name: name ?? defaultWorldName(number), openedAt: now };
}
