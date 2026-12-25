import {
    attackLandedAt,
    rallyLandingParticipants,
    settleWith,
    type Base,
    type ContentPack,
    type IncomingAttack,
    type SettleSources,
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
 * Lands the attacks that are due by `upTo`, those of marches and of rallies, first to last, as the
 * list of arrivals does: each one settles whoever attacks, the target and the allies stationed
 * there to its moment, and saves them all.
 */
export async function landAttacks(world: World, upTo: Date) {
    for (;;) {
        const due = [...world.ids()]
            .flatMap((id) => world.load(id).incoming.map((attack) => ({ attack, targetId: id })))
            .filter(({ attack }) => !attack.result && attack.arrivesAt <= upTo)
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
    { attack, targetId }: { attack: IncomingAttack; targetId: string }
) {
    const { marchId, arrivesAt } = attack;
    const attackerBaseIds = await attackersOf(sources, attack);
    if (attackerBaseIds.length === 0) {
        // Called off or back, which takes it off the list and from the target.
        const target = load(targetId);
        const incoming = target.incoming.filter((other) => other.marchId !== marchId);
        save({ ...target, incoming });
        return;
    }

    const settledAt = (id: string) =>
        settleWith(pack, sources, load(id), arrivesAt, { landing: marchId });
    const target = await settledAt(targetId);
    const { result } = target.incoming.find((incoming) => incoming.marchId === marchId)!;
    const allyIds = target.reinforcements
        .filter(({ hostBaseId, defences }) => hostBaseId === targetId && defences.length > 0)
        .map(({ senderBaseId }) => senderBaseId);

    const others = await Promise.all([...attackerBaseIds, ...new Set(allyIds)].map(settledAt));
    for (const base of [target, ...others]) {
        save(attackLandedAt(pack, base, marchId, { target, result: result!, attackerBaseIds }));
    }
}

async function attackersOf(sources: SettleSources, attack: IncomingAttack): Promise<Array<string>> {
    if (!("rallyId" in attack)) {
        return [attack.attackerBaseId];
    }
    const [rally] = await sources.rallies([attack.rallyId]);
    return rallyLandingParticipants(rally).map(({ baseId }) => baseId);
}
