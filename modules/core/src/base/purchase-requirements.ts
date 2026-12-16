import type { ContentPack, PurchaseRequirements } from "../content/content-pack.js";
import { vipStatus } from "../vip/vip.js";
import type { Base } from "./base.js";
import { unmetRequirements } from "./requirements.js";

/** Whether the settled base lacks a prerequisite. Does not check payment, stock, or timing. */
export function isPurchaseLocked(
    pack: ContentPack,
    base: Pick<Base, "buildings" | "research" | "vipPoints">,
    requires: PurchaseRequirements | undefined
): boolean {
    return (
        requires !== undefined &&
        (unmetRequirements(base, requires.levels).length > 0 ||
            (requires.vipLevel !== undefined && vipStatus(pack, base).level < requires.vipLevel))
    );
}
