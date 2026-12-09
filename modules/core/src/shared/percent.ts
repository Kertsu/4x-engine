/** Percentages in packs and grants are whole numbers out of this. */
export const PERCENT = 100;

/** `percent` % of `value`, e.g. `percentOf(200, 30)` is 60. */
export function percentOf(value: number, percent: number): number {
    return (value * percent) / PERCENT;
}

/** `value` raised by a percentage bonus (lowered by a negative one), e.g. `withBonus(200, 30)` is 260. */
export function withBonus(value: number, percent: number): number {
    return value * (1 + percent / PERCENT);
}
