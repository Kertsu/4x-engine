import { mapValues } from "es-toolkit";

import type { BuildingDef, BuildingLevel, ContentPack } from "../content/content-pack.js";
import type { Amounts } from "../shared/amounts.js";
import { MS_PER_SECOND, SECONDS_PER_HOUR } from "../shared/time.js";
import type { Base } from "./base.js";

/** Amounts closer than this to 0 or to a cap are snapped, so float error never leaves dust. */
const EPSILON = 1e-9;

/** A production step only guards against a pack that somehow oscillates; none takes this many. */
const MAX_PRODUCTION_STEPS = 1000;

export type Economy = { ratePerSecond: Amounts; caps: Amounts };

export type ResourceCredit = { base: Base; added: Amounts; debtPaid: Amounts };

/**
 * The current level of every built instance, in pack order and then slot order. Whatever is summed
 * over these counts each instance.
 */
export function currentBuildingLevels(
    pack: ContentPack,
    buildings: Base["buildings"]
): Array<BuildingLevel> {
    return pack.buildings.flatMap((building) => builtLevelsOf(building, buildings));
}

/** The current level of every built instance of one building, in slot order. */
export function builtLevelsOf(
    building: BuildingDef,
    buildings: Base["buildings"]
): Array<BuildingLevel> {
    return (buildings[building.id] ?? [])
        .filter((level) => level > 0)
        .map((level) => building.levels[level - 1]);
}

/** Storage caps implied by the current building levels. */
export function capsFor(pack: ContentPack, buildings: Base["buildings"]): Amounts {
    const caps: Amounts = Object.fromEntries(
        pack.resources.map((resource) => [
            resource.id,
            resource.premium ? Infinity : resource.defaultStorage,
        ])
    );

    for (const level of currentBuildingLevels(pack, buildings)) {
        for (const [resourceId, cap] of Object.entries(level.storage)) {
            caps[resourceId] += cap;
        }
    }

    return caps;
}

/** Amounts an attacker can't take, from the current building levels. */
export function protectedFor(pack: ContentPack, buildings: Base["buildings"]): Amounts {
    const protectedAmounts: Amounts = {};

    for (const level of currentBuildingLevels(pack, buildings)) {
        for (const [resourceId, amount] of Object.entries(level.protected)) {
            protectedAmounts[resourceId] = (protectedAmounts[resourceId] ?? 0) + amount;
        }
    }

    return protectedAmounts;
}

/**
 * Net per-second rates and caps for the given levels and current amounts.
 *
 * A building that consumes inputs runs all or nothing. It stops when an input is empty and would
 * keep falling, or when every resource it produces is at its cap and would keep rising. A stopped
 * processor neither consumes nor produces, so a full store never wastes inputs. Stopping one
 * building only raises the net rate of its inputs, so the loop deactivates at most once per
 * building. Each instance of a building runs and stops on its own.
 */
export function economy(
    pack: ContentPack,
    buildings: Base["buildings"],
    resources: Amounts,
    debt: Amounts = {}
): Economy {
    const caps = capsFor(pack, buildings);
    const levels = currentBuildingLevels(pack, buildings);
    const isRunning = levels.map(() => true);

    const netRate = () => {
        const rate: Amounts = Object.fromEntries(
            pack.resources.map((resource) => [resource.id, 0])
        );

        levels.forEach((level, index) => {
            if (!isRunning[index]) {
                return;
            }
            for (const [resourceId, perHour] of Object.entries(level.productionPerHour)) {
                rate[resourceId] += perHour / SECONDS_PER_HOUR;
            }
            for (const [resourceId, perHour] of Object.entries(level.consumptionPerHour)) {
                rate[resourceId] -= perHour / SECONDS_PER_HOUR;
            }
        });

        return rate;
    };

    let rate = netRate();
    for (let changed = true; changed;) {
        changed = false;

        levels.forEach((level, index) => {
            const inputs = Object.keys(level.consumptionPerHour);
            if (!isRunning[index] || inputs.length === 0) {
                return;
            }

            const outputs = Object.keys(level.productionPerHour);
            const isStarved = inputs.some(
                (resourceId) => (resources[resourceId] ?? 0) <= 0 && rate[resourceId] < 0
            );
            const isFull =
                outputs.length > 0 &&
                outputs.every(
                    (resourceId) =>
                        (resources[resourceId] ?? 0) >=
                            caps[resourceId] + (debt[resourceId] ?? 0) && rate[resourceId] > 0
                );

            if (isStarved || isFull) {
                isRunning[index] = false;
                changed = true;
                rate = netRate();
            }
        });
    }

    return { ratePerSecond: rate, caps };
}

/**
 * Applies constant rates for `seconds`. Rising amounts stop at the cap (amounts already above it
 * are kept, never reduced by the cap); falling amounts stop at 0.
 */
export function accrue(
    stored: Amounts,
    ratePerSecond: Amounts,
    caps: Amounts,
    seconds: number
): Amounts {
    const elapsedSeconds = Math.max(0, seconds);

    return mapValues(stored, (amount, resourceId) => {
        const rate = ratePerSecond[resourceId] ?? 0;
        const cap = caps[resourceId] ?? Infinity;

        if (rate > 0) {
            if (amount >= cap) {
                return amount;
            }
            const next = amount + rate * elapsedSeconds;
            return next >= cap - EPSILON ? cap : next;
        }

        const next = amount + rate * elapsedSeconds;
        return next <= EPSILON ? 0 : next;
    });
}

/** Seconds until some resource empties or fills at these rates, or Infinity. */
function secondsToNextLimit(resources: Amounts, ratePerSecond: Amounts, caps: Amounts): number {
    let soonest = Infinity;

    for (const [resourceId, amount] of Object.entries(resources)) {
        const rate = ratePerSecond[resourceId] ?? 0;
        const cap = caps[resourceId] ?? Infinity;

        if (rate < 0 && amount > 0) {
            soonest = Math.min(soonest, amount / -rate);
        } else if (rate > 0 && amount < cap) {
            soonest = Math.min(soonest, (cap - amount) / rate);
        }
    }

    return soonest;
}

/**
 * Production in segments: rates are constant until a resource empties or fills, so settle up to
 * that moment, recompute the rates and repeat. Each step empties or fills at least one resource,
 * and the step limit only protects against a pack that somehow oscillates.
 */
export function advanceProduction(pack: ContentPack, base: Base, to: Date): Base {
    let resources = base.resources;
    const debt = { ...base.debt };
    let atMs = base.resourcesAt.getTime();
    const endMs = to.getTime();

    for (let step = 0; atMs < endMs && step < MAX_PRODUCTION_STEPS; step++) {
        const { ratePerSecond, caps } = economy(pack, base.buildings, resources, debt);
        for (const [resourceId, owed] of Object.entries(debt)) {
            caps[resourceId] = (caps[resourceId] ?? Infinity) + owed;
        }
        const seconds = Math.min(
            (endMs - atMs) / MS_PER_SECOND,
            secondsToNextLimit(resources, ratePerSecond, caps)
        );

        const accrued = accrue(resources, ratePerSecond, caps, seconds);
        for (const resourceId of Object.keys(debt)) {
            const gain = (accrued[resourceId] ?? 0) - (resources[resourceId] ?? 0);
            if (gain > 0) {
                accrued[resourceId] -= payDebt(debt, resourceId, gain);
            }
        }
        resources = accrued;
        atMs = Math.min(endMs, atMs + seconds * MS_PER_SECOND);
    }

    return { ...base, resources, debt, resourcesAt: to };
}

function payDebt(debt: Amounts, resourceId: string, gain: number): number {
    const owed = debt[resourceId] ?? 0;
    const paid = Math.min(owed, gain);
    if (paid === owed) {
        delete debt[resourceId];
    } else {
        debt[resourceId] = owed - paid;
    }
    return paid;
}

/**
 * Gives back amounts the base had paid, all of them: they pay resource debt first, as any credit,
 * and the rest is kept also above the cap, where production stops.
 */
export function returnResources(base: Base, amounts: Amounts): Base {
    const resources = { ...base.resources };
    const debt = { ...base.debt };
    for (const [resourceId, amount] of Object.entries(amounts)) {
        const paid = payDebt(debt, resourceId, amount);
        resources[resourceId] = (resources[resourceId] ?? 0) + amount - paid;
    }

    return { ...base, resources, debt };
}

/** Pays resource debt first, then fills storage. Only `added` is spendable. */
export function creditResources(pack: ContentPack, base: Base, amounts: Amounts): ResourceCredit {
    const caps = capsFor(pack, base.buildings);
    const resources = { ...base.resources };
    const debt = { ...base.debt };
    const added: Amounts = {};
    const debtPaid: Amounts = {};

    for (const [resourceId, amount] of Object.entries(amounts)) {
        const paid = payDebt(debt, resourceId, amount);
        if (paid > 0) {
            debtPaid[resourceId] = paid;
        }
        const room = Math.max(0, (caps[resourceId] ?? Infinity) - (resources[resourceId] ?? 0));

        added[resourceId] = Math.min(amount - paid, room);
        resources[resourceId] = (resources[resourceId] ?? 0) + added[resourceId];
    }

    return { base: { ...base, resources, debt }, added, debtPaid };
}
