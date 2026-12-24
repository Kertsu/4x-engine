/** A small, seeded pseudo-random generator, so a failing run can be repeated by its seed. */
export function randomFrom(seed: number) {
    let random = seed;
    return (limit: number) => {
        random = (Math.imul(random, 1_103_515_245) + 12_345) & 0x7fffffff;
        return Math.floor((random / 0x80000000) * limit);
    };
}
