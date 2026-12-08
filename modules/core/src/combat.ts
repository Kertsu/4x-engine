import type { ContentPack } from "./content.js";
import { defineErrors } from "./errors.js";

export const CombatErrors = defineErrors({
    UNIT_CANNOT_FIGHT: "invalid",
    INVALID_COUNT: "invalid",
    INVALID_MODIFIER: "invalid",
});

export type Army = Record<string, number>;

export type CombatResult = {
    winner: "attacker" | "defender" | "draw";
    rounds: number;
    attackerLosses: Army;
    defenderLosses: Army;
};

/** Fights end in a draw if neither side is wiped out by then. */
export const MAX_COMBAT_ROUNDS = 20;

const EPSILON = 1e-9;

export type CombatStat = "hp" | "atk" | "def" | "speed";

/**
 * A percentage bonus (negative for a malus) to one stat. `class` limits it to units of that
 * class; `when` limits it to the side that attacks or defends. Bonuses on a stat add up.
 */
export type CombatModifier = {
    stat: CombatStat;
    percent: number;
    class?: string;
    when?: "always" | "attacking" | "defending";
};

export type CombatModifiers = { attacker?: CombatModifier[]; defender?: CombatModifier[] };

type Stack = {
    unitId: string;
    class: string | undefined;
    count: number;
    hp: number;
    atk: number;
    def: number;
    speed: number;
    pool: number;
};

function stacks(
    pack: ContentPack,
    army: Army,
    role: "attacking" | "defending",
    mods: CombatModifier[]
): Stack[] {
    return Object.entries(army)
        .filter(([, count]) => count !== 0)
        .map(([unitId, count]) => {
            if (!Number.isInteger(count) || count < 0) {
                throw CombatErrors.INVALID_COUNT(`invalid count for "${unitId}"`);
            }
            const unit = pack.units.find((u) => u.id === unitId);
            if (!unit?.stats) {
                throw CombatErrors.UNIT_CANNOT_FIGHT(`unit "${unitId}" has no combat stats`);
            }
            const applies = (m: CombatModifier) =>
                (m.class === undefined || m.class === unit.class) &&
                (m.when === undefined || m.when === "always" || m.when === role);
            const stat = (name: CombatStat) => {
                const percent = mods
                    .filter((m) => m.stat === name && applies(m))
                    .reduce((sum, m) => sum + m.percent, 0);
                return Math.max(0, unit.stats![name] * (1 + percent / 100));
            };
            const hp = stat("hp");
            if (hp <= 0) {
                throw CombatErrors.INVALID_MODIFIER(`modifiers leave "${unitId}" with no hp`);
            }
            return {
                unitId,
                class: unit.class,
                count,
                hp,
                atk: stat("atk"),
                def: stat("def"),
                speed: stat("speed"),
                pool: count * hp,
            };
        });
}

/** Units still standing: a stack with any hp left counts its partly damaged unit. */
const alive = (s: Stack) => Math.ceil(s.pool / s.hp - EPSILON);

const multiplier = (pack: ContentPack, from: Stack, to: Stack) =>
    (from.class !== undefined && to.class !== undefined
        ? pack.classDamage[from.class]?.[to.class]
        : undefined) ?? 1;

/**
 * Damage each target stack takes from `strikers`: each striker's `standing × atk` is split by
 * the targets' share of remaining hp, times the class multiplier, times 100 / (100 + def).
 */
function damageTo(pack: ContentPack, strikers: Stack[], targets: Stack[]): number[] {
    const total = targets.reduce((sum, t) => sum + t.pool, 0);
    return targets.map((t) =>
        total <= 0
            ? 0
            : strikers.reduce(
                  (sum, s) => sum + ((alive(s) * s.atk * t.pool) / total) * multiplier(pack, s, t),
                  0
              ) *
              (100 / (100 + t.def))
    );
}

function apply(targets: Stack[], damage: number[]) {
    targets.forEach((t, i) => {
        t.pool = Math.max(0, t.pool - damage[i]);
        if (t.pool < EPSILON) {
            t.pool = 0;
        }
    });
}

/** One round: stacks strike in descending speed; stacks with equal speed strike together. */
function fightRound(pack: ContentPack, a: Stack[], d: Stack[]) {
    const speeds = [...new Set([...a, ...d].map((s) => s.speed))].toSorted((x, y) => y - x);
    for (const speed of speeds) {
        const fast = (side: Stack[]) => side.filter((s) => s.speed === speed);
        const toD = damageTo(pack, fast(a), d);
        const toA = damageTo(pack, fast(d), a);
        apply(d, toD);
        apply(a, toA);
    }
}

const standing = (side: Stack[]) => side.some((s) => alive(s) > 0);

const losses = (side: Stack[]): Army =>
    Object.fromEntries(side.map((s) => [s.unitId, s.count - alive(s)]));

/**
 * Resolves a fight between two armies. Pure and deterministic: no randomness.
 * See README "Combat" for the formula. `modifiers` come from the caller (research, leaders, ...).
 */
export function resolveCombat(
    pack: ContentPack,
    attacker: Army,
    defender: Army,
    modifiers: CombatModifiers = {}
): CombatResult {
    const a = stacks(pack, attacker, "attacking", modifiers.attacker ?? []);
    const d = stacks(pack, defender, "defending", modifiers.defender ?? []);
    let rounds = 0;
    while (rounds < MAX_COMBAT_ROUNDS && standing(a) && standing(d)) {
        fightRound(pack, a, d);
        rounds++;
    }
    const aUp = standing(a);
    const dUp = standing(d);
    return {
        winner: aUp && !dUp ? "attacker" : dUp && !aUp ? "defender" : "draw",
        rounds,
        attackerLosses: losses(a),
        defenderLosses: losses(d),
    };
}
