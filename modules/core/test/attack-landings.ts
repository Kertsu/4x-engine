import {
    attackLandedAt,
    settleWith,
    type Base,
    type ContentPack,
    type SettleSources,
    type SoloBaseAttack,
} from "../src/index.js";

/** The bases of a test, as its repositories hold them. */
type World = {
    pack: ContentPack;
    sources: SettleSources;
    /** The ids of every base, and one of them as it is loaded. */
    ids: () => Iterable<string>;
    load: (id: string) => Base;
    save: (base: Base) => void;
};

/**
 * Lands the attacks of marches that are due by `upTo`, first to last, as the list of arrivals does:
 * each one settles the attacker, the target and the allies stationed there to its moment, and
 * saves them all.
 */
export async function landAttacks(world: World, upTo: Date) {
    for (;;) {
        const due = [...world.ids()]
            .flatMap((id) => world.load(id).incoming.map((attack) => ({ attack, targetId: id })))
            .filter(
                (entry): entry is { attack: SoloBaseAttack; targetId: string } =>
                    !("rallyId" in entry.attack) &&
                    !entry.attack.result &&
                    entry.attack.arrivesAt <= upTo
            )
            .toSorted(
                ({ attack: left }, { attack: right }) =>
                    left.arrivesAt.getTime() - right.arrivesAt.getTime() ||
                    (left.marchId < right.marchId ? -1 : 1)
            );
        if (due.length === 0) {
            return;
        }
        await land(world, due[0]);
    }
}

async function land(
    { pack, sources, load, save }: World,
    { attack, targetId }: { attack: SoloBaseAttack; targetId: string }
) {
    const { marchId, attackerBaseId, arrivesAt } = attack;
    const settledAt = (id: string) =>
        settleWith(pack, sources, load(id), arrivesAt, { landing: [marchId] });
    const target = await settledAt(targetId);
    const { result } = target.incoming.find((incoming) => incoming.marchId === marchId)!;
    const allyIds = target.reinforcements
        .filter(({ hostBaseId, defences }) => hostBaseId === targetId && defences.length > 0)
        .map(({ senderBaseId }) => senderBaseId);

    const others = await Promise.all([attackerBaseId, ...new Set(allyIds)].map(settledAt));
    for (const base of [target, ...others]) {
        save(attackLandedAt(pack, base, marchId, { target, result: result! }));
    }
}
