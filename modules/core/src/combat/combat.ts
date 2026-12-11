import type { ContentPack } from "../content/content-pack.js";
import { withBonus } from "../shared/percent.js";
import { CombatErrors } from "./combat-errors.js";

/** Units by unit id: `{ unitId: count }`. */
export type Army = Record<string, number>;

export type CombatWinner = "attacker" | "defender" | "draw";

export type CombatResult = {
    winner: CombatWinner;
    rounds: number;
    attackerLosses: Army;
    defenderLosses: Army;
};

/** Fights end in a draw if neither side is wiped out by then. */
export const MAX_COMBAT_ROUNDS = 20;

/** Damage taken is multiplied by DEFENCE_SCALE / (DEFENCE_SCALE + def). */
const DEFENCE_SCALE = 100;

/** Hit points closer than this to 0 count as 0, so float error never keeps a unit standing. */
const EPSILON = 1e-9;

export type CombatStat = "hp" | "atk" | "def" | "speed";

export type CombatSide = "attacking" | "defending";

/**
 * A percentage bonus (negative for a malus) to one stat. `class` limits it to units of that
 * class; `when` limits it to the side that attacks or defends. Bonuses on a stat add up.
 */
export type CombatModifier = {
    stat: CombatStat;
    percent: number;
    class?: string;
    when?: "always" | CombatSide;
};

export type CombatModifiers = { attacker?: CombatModifier[]; defender?: CombatModifier[] };

/** One unit type on one side of a fight, with its stats after modifiers. */
type Stack = {
    unitId: string;
    class: string | undefined;
    count: number;
    hp: number;
    atk: number;
    def: number;
    speed: number;
    /** Hit points left across the whole stack. */
    hitPoints: number;
};

/**
 * Resolves a fight between two armies. Pure and deterministic: no randomness.
 * See docs/content-pack/combat.md for the formula. `modifiers` come from the caller (research, leaders, ...).
 *
 * Throws `INVALID_COUNT` for a count that is not a whole number, `UNIT_CANNOT_FIGHT` for a unit
 * without combat stats, and `INVALID_MODIFIER` when modifiers leave a unit with no hp.
 */
export function resolveCombat(
    pack: ContentPack,
    attacker: Army,
    defender: Army,
    modifiers: CombatModifiers = {}
): CombatResult {
    const attackers = toStacks(pack, attacker, "attacking", modifiers.attacker ?? []);
    const defenders = toStacks(pack, defender, "defending", modifiers.defender ?? []);

    let rounds = 0;
    while (rounds < MAX_COMBAT_ROUNDS && isStanding(attackers) && isStanding(defenders)) {
        fightRound(pack, attackers, defenders);
        rounds++;
    }

    return {
        winner: winnerOf(isStanding(attackers), isStanding(defenders)),
        rounds,
        attackerLosses: lossesOf(attackers),
        defenderLosses: lossesOf(defenders),
    };
}

function winnerOf(attackerStanding: boolean, defenderStanding: boolean): CombatWinner {
    if (attackerStanding && !defenderStanding) {
        return "attacker";
    }
    if (defenderStanding && !attackerStanding) {
        return "defender";
    }
    return "draw";
}

function toStacks(
    pack: ContentPack,
    army: Army,
    side: CombatSide,
    modifiers: CombatModifier[]
): Stack[] {
    return Object.entries(army)
        .filter(([, count]) => count !== 0)
        .map(([unitId, count]) => {
            if (!Number.isInteger(count) || count < 0) {
                throw CombatErrors.INVALID_COUNT(`invalid count for "${unitId}"`);
            }

            const unit = pack.units.find((candidate) => candidate.id === unitId);
            const stats = unit?.stats;
            if (!unit || !stats) {
                throw CombatErrors.UNIT_CANNOT_FIGHT(`unit "${unitId}" has no combat stats`);
            }

            const applies = (modifier: CombatModifier) =>
                (modifier.class === undefined || modifier.class === unit.class) &&
                (modifier.when === undefined ||
                    modifier.when === "always" ||
                    modifier.when === side);

            const statOf = (stat: CombatStat) => {
                const percent = modifiers
                    .filter((modifier) => modifier.stat === stat && applies(modifier))
                    .reduce((sum, modifier) => sum + modifier.percent, 0);

                return Math.max(0, withBonus(stats[stat], percent));
            };

            const hp = statOf("hp");
            if (hp <= 0) {
                throw CombatErrors.INVALID_MODIFIER(`modifiers leave "${unitId}" with no hp`);
            }

            return {
                unitId,
                class: unit.class,
                count,
                hp,
                atk: statOf("atk"),
                def: statOf("def"),
                speed: statOf("speed"),
                hitPoints: count * hp,
            };
        });
}

/** Units still standing: a stack with any hp left counts its partly damaged unit. */
function unitsStanding(stack: Stack): number {
    return Math.ceil(stack.hitPoints / stack.hp - EPSILON);
}

function isStanding(side: Stack[]): boolean {
    return side.some((stack) => unitsStanding(stack) > 0);
}

function lossesOf(side: Stack[]): Army {
    return Object.fromEntries(
        side.map((stack) => [stack.unitId, stack.count - unitsStanding(stack)])
    );
}

function classMultiplier(pack: ContentPack, striker: Stack, target: Stack): number {
    if (striker.class === undefined || target.class === undefined) {
        return 1;
    }
    return pack.classDamage[striker.class]?.[target.class] ?? 1;
}

/**
 * Damage each target stack takes from `strikers`: each striker's `standing × atk` is split by
 * the targets' share of remaining hp, times the class multiplier, times 100 / (100 + def).
 */
function damageTo(pack: ContentPack, strikers: Stack[], targets: Stack[]): number[] {
    const totalHitPoints = targets.reduce((sum, target) => sum + target.hitPoints, 0);

    return targets.map((target) => {
        if (totalHitPoints <= 0) {
            return 0;
        }

        const dealt = strikers.reduce(
            (sum, striker) =>
                sum +
                ((unitsStanding(striker) * striker.atk * target.hitPoints) / totalHitPoints) *
                    classMultiplier(pack, striker, target),
            0
        );

        return dealt * (DEFENCE_SCALE / (DEFENCE_SCALE + target.def));
    });
}

function applyDamage(targets: Stack[], damage: number[]) {
    targets.forEach((target, index) => {
        target.hitPoints = Math.max(0, target.hitPoints - damage[index]);
        if (target.hitPoints < EPSILON) {
            target.hitPoints = 0;
        }
    });
}

/** One round: stacks strike in descending speed; stacks with equal speed strike together. */
function fightRound(pack: ContentPack, attackers: Stack[], defenders: Stack[]) {
    const speeds = [...new Set([...attackers, ...defenders].map((stack) => stack.speed))].toSorted(
        (left, right) => right - left
    );

    for (const speed of speeds) {
        const strikingAt = (side: Stack[]) => side.filter((stack) => stack.speed === speed);

        const damageToDefenders = damageTo(pack, strikingAt(attackers), defenders);
        const damageToAttackers = damageTo(pack, strikingAt(defenders), attackers);

        applyDamage(defenders, damageToDefenders);
        applyDamage(attackers, damageToAttackers);
    }
}
