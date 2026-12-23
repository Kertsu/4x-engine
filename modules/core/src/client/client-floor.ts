import { ClientUpdateRequired } from "./client-errors.js";
import {
    compareClientVersions,
    type ClientPlatform,
    type ClientVersion,
    type FloorPlatform,
} from "./client-version.js";

/** The oldest app version each platform may use, for those that have one. */
export type ClientFloor = Partial<Record<FloorPlatform, ClientVersion>>;

/**
 * Throws `CLIENT_UPDATE_REQUIRED` when `version` is older than the floor of `platform`. Never for
 * `other` or a platform without a floor.
 */
export function requireClientFloor(
    floor: ClientFloor,
    platform: ClientPlatform,
    version: ClientVersion
) {
    if (platform === "other") {
        return;
    }
    const minimum = floor[platform];
    if (minimum && compareClientVersions(version, minimum) < 0) {
        throw new ClientUpdateRequired(platform, minimum.text);
    }
}
