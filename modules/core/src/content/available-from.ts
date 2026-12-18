/** An entry of the pack that may wait for its time, such as a store offer. */
export type Startable = { availableFrom?: Date };

/**
 * Whether `entry` has started at `at`: it has no `availableFrom`, or `at` is that instant or
 * later. Before it, the entry is "not started": players can't see it or start it, while live
 * content may still name it.
 */
export function hasStarted(entry: Startable, at: Date): boolean {
    return entry.availableFrom === undefined || at >= entry.availableFrom;
}
