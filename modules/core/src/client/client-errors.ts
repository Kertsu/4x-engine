import { DomainError } from "../shared/domain-error.js";
import type { FloorPlatform } from "./client-version.js";

/** The app is older than the pack's floor for its platform; the player has to update it. */
export class ClientUpdateRequired extends DomainError {
    constructor(platform: FloorPlatform, minVersion: string) {
        super(
            "CLIENT_UPDATE_REQUIRED",
            "update_required",
            `this game needs ${platform} app version ${minVersion} or later`,
            { platform, minVersion }
        );
    }
}
