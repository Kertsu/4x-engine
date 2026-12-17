import type { Base } from "../base/base.js";
import { MapErrors } from "./map-errors.js";

/**
 * Throws `DIFFERENT_MAP` unless troops from `sender` can walk to `target`: both stand on the same
 * world's map. Anything that walks checks it as soon as it knows the target exists and isn't the
 * sender itself, before any other rule about the target, so a refusal tells no more about a base
 * on another map than that map shows.
 */
export function requireSameMap(
    sender: Pick<Base, "mapWorldId">,
    target: Pick<Base, "mapWorldId">
): void {
    if (sender.mapWorldId !== target.mapWorldId) {
        throw MapErrors.DIFFERENT_MAP("both must be on the same world's map");
    }
}
