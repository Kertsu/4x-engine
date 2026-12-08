import type { ContentPack } from "./content.js";
import { defineErrors } from "./errors.js";

export const CombatErrors = defineErrors({
    UNIT_CANNOT_FIGHT: "invalid",
    INVALID_COUNT: "invalid",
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

type Stack = { unitId: string; count: number; hp: number; atk: number; def: number; pool: number };

function stacks(pack: ContentPack, army: Army): Stack[] {
    return Object.entries(army)
        .filter(([, count]) => count !== 0)
        .map(([unitId, count]) => {
            if (!Number.isInteger(count) || count < 0) {
                throw CombatErrors.INVALID_COUNT(`invalid count for "${unitId}"`);
            }
            const stats = pack.units.find((u) => u.id === unitId)?.stats;
            if (!stats) {
                throw CombatErrors.UNIT_CANNOT_FIGHT(`unit "${unitId}" has no combat stats`);
            }
            return { unitId, count, ...stats, pool: count * stats.hp };
        });
}

/** Units still standing: a stack with any hp left counts its partly damaged unit. */
const alive = (s: Stack) => Math.ceil(s.pool / s.hp - EPSILON);

const damageOf = (side: Stack[]) => side.reduce((sum, s) => sum + alive(s) * s.atk, 0);

/** Spreads `damage` over the stacks by their share of remaining hp, reduced by each stack's def. */
function takeDamage(side: Stack[], damage: number) {
    const total = side.reduce((sum, s) => sum + s.pool, 0);
    for (const s of side) {
        if (total <= 0) {
            break;
        }
        const taken = ((damage * s.pool) / total) * (100 / (100 + s.def));
        s.pool = Math.max(0, s.pool - taken);
        if (s.pool < EPSILON) {
            s.pool = 0;
        }
    }
}

const standing = (side: Stack[]) => side.some((s) => alive(s) > 0);

const losses = (side: Stack[]): Army =>
    Object.fromEntries(side.map((s) => [s.unitId, s.count - alive(s)]));

/**
 * Resolves a fight between two armies. Pure and deterministic: no randomness.
 * Each round both sides strike at once; see README "Combat" for the formula.
 */
export function resolveCombat(pack: ContentPack, attacker: Army, defender: Army): CombatResult {
    const a = stacks(pack, attacker);
    const d = stacks(pack, defender);
    let rounds = 0;
    while (rounds < MAX_COMBAT_ROUNDS && standing(a) && standing(d)) {
        const toDefender = damageOf(a);
        const toAttacker = damageOf(d);
        takeDamage(d, toDefender);
        takeDamage(a, toAttacker);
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
