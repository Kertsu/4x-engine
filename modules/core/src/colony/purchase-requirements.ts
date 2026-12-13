import type { ContentPack, PurchaseRequirements } from "../content/content-pack.js";
import { vipStatus } from "../vip/vip.js";
import type { Colony } from "./colony.js";
import { unmetRequirements } from "./requirements.js";

/** Whether the settled colony lacks a prerequisite. Does not check payment, stock, or timing. */
export function isPurchaseLocked(
    pack: ContentPack,
    colony: Pick<Colony, "buildings" | "research" | "vipPoints">,
    requires: PurchaseRequirements | undefined
): boolean {
    return (
        requires !== undefined &&
        (unmetRequirements(colony, requires.levels).length > 0 ||
            (requires.vipLevel !== undefined && vipStatus(pack, colony).level < requires.vipLevel))
    );
}
