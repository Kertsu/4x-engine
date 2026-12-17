/**
 * Every domain event, by type, with its payload. An action publishes them on the bus (see
 * DomainEventBus), and listeners elsewhere react without the action knowing them.
 *
 * A payload holds ids, times and what a listener needs to find the rest in the database, which it
 * reads in the same transaction. Nothing a player couldn't see in game about another base: no army
 * sizes. A new event gets its type here, with who publishes it.
 */
export type DomainEvents = {
    "march.dispatched": MarchDispatched;
    "alliance.disbanded": AllianceDisbanded;
};

export type DomainEventType = keyof DomainEvents;

/** An event of `Type`. Without a type, any event: its payload is that of one of the types. */
export type DomainEvent<Type extends DomainEventType = DomainEventType> = {
    type: Type;
    payload: DomainEvents[Type];
};

/**
 * A march has left its base: to a spawn, to gather at a node, to attack a base, or in a rally,
 * leading it or joining it. Published by `POST /bases/:id/marches`, `POST /bases/:id/rallies` and
 * `POST /bases/:id/rallies/:rallyId/join`, once for each march they send.
 */
export type MarchDispatched = {
    marchId: string;
    /** The base that sent it. */
    baseId: string;
    /** The world whose map it walks on: a spawn or node id names one in every world. */
    worldId: string;
    target: { spawnId: string } | { nodeId: string } | { baseId: string };
    /** The rally the march is part of, when it leaves the leader, and whether it leads it. */
    rally: { id: string; launchAt: Date; leads: boolean } | null;
    /** When it reaches the target: lands on a base or a spawn, or starts to gather. */
    arrivesAt: Date;
    /** When it is home again, unless it is recalled. For a march to a node, an estimate. */
    returnsAt: Date;
};

/**
 * An alliance is gone: its leader disbanded it, or its last member left. Published by
 * `POST /bases/:id/alliance/disband` and `POST /bases/:id/alliance/leave`, while the alliance's
 * row is still locked, so nobody can post in its name or join it meanwhile.
 */
export type AllianceDisbanded = {
    allianceId: string;
    /** When every stint ended. */
    at: Date;
};
