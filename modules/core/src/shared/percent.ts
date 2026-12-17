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

/**
 * `percent` % of the whole number `value`, rounded down, computed exactly with whole numbers so
 * that a large value isn't rounded first: `floorPercentOf(9_007_199_254_740_953, 100)` is that
 * value again. A decimal percent counts as the shortest decimal that prints it, so 12.5 is
 * exactly 12.5 (125 / 10). A result above Number.MAX_SAFE_INTEGER becomes the nearest number.
 * Both arguments are finite and at least 0.
 */
export function floorPercentOf(value: number, percent: number): number {
    const { numerator, denominator } = exactFraction(percent);
    return Number((BigInt(value) * numerator) / (denominator * BigInt(PERCENT)));
}

/** A finite number as the fraction its shortest decimal form writes, such as 1.5e-7 = 15 / 10^8. */
function exactFraction(value: number): { numerator: bigint; denominator: bigint } {
    const [decimal, exponentText = "0"] = value.toString().split("e");
    const [whole, fraction = ""] = decimal.split(".");
    const digits = BigInt(whole + fraction);
    const exponent = Number(exponentText) - fraction.length;

    return exponent >= 0
        ? { numerator: digits * 10n ** BigInt(exponent), denominator: 1n }
        : { numerator: digits, denominator: 10n ** BigInt(-exponent) };
}
