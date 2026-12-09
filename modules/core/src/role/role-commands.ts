import type { Colony } from "../colony/colony.js";
import type { ContentPack } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { RoleErrors } from "./role-errors.js";

/**
 * Picks the colony's role. A role is chosen once: switching is not supported yet.
 *
 * Throws `UNKNOWN_ROLE` for an id the pack doesn't have, and `ROLE_ALREADY_CHOSEN` once the
 * colony has one.
 */
export function chooseRole(pack: ContentPack, colony: Colony, roleId: string, now: Date): Colony {
    const settled = settle(pack, colony, now);

    if (!pack.roles.some((role) => role.id === roleId)) {
        throw RoleErrors.UNKNOWN_ROLE(`unknown role "${roleId}"`);
    }
    if (settled.role !== null) {
        throw RoleErrors.ROLE_ALREADY_CHOSEN();
    }

    return { ...settled, role: roleId };
}
