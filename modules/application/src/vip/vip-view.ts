import {
    hasClaimedVipDaily,
    vipStatus,
    type Colony,
    type CombatModifier,
    type ContentPack,
    type GrantSource,
    type RoleEffect,
} from "@4x-engine/core";

export type VipView = {
    level: number;
    points: number;
    nextLevelPoints: number | null;
    bonuses: { grants: GrantSource; modifiers: Array<CombatModifier>; effects: Array<RoleEffect> };
    dailyClaimed: boolean;
};

export function toVipView(pack: ContentPack, colony: Colony, now: Date): VipView {
    const { level, current, next } = vipStatus(pack, colony);
    return {
        level,
        points: colony.vipPoints,
        nextLevelPoints: next?.points ?? null,
        bonuses: {
            grants: current?.grants ?? {},
            modifiers: current?.modifiers ?? [],
            effects: current?.effects ?? [],
        },
        dailyClaimed: hasClaimedVipDaily(pack, colony, now),
    };
}
