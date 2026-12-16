import {
    hasClaimedVipDaily,
    vipStatus,
    type Base,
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

export function toVipView(pack: ContentPack, base: Base, now: Date): VipView {
    const { level, current, next } = vipStatus(pack, base);
    return {
        level,
        points: base.vipPoints,
        nextLevelPoints: next?.points ?? null,
        bonuses: {
            grants: current?.grants ?? {},
            modifiers: current?.modifiers ?? [],
            effects: current?.effects ?? [],
        },
        dailyClaimed: hasClaimedVipDaily(pack, base, now),
    };
}
