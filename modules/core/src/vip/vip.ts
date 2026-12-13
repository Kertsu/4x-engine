import type { Colony } from "../colony/colony.js";
import type { ContentPack } from "../content/content-pack.js";

export function vipStatus(pack: ContentPack, colony: Pick<Colony, "vipPoints">) {
    const levels = pack.vip?.levels;
    const level = levels?.findLastIndex(({ points }) => points <= colony.vipPoints) ?? 0;
    return { level, current: levels?.[level], next: levels?.[level + 1] };
}
