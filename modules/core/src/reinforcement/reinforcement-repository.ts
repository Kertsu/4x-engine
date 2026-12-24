import type {
    RecalledReinforcement,
    Reinforcement,
    ReinforcementDefence,
} from "./reinforcement.js";

/** What is known of a deployment's fights without settling its host. */
export type HostFights = {
    /** Every fight that is saved, in landing order. */
    defences: Array<ReinforcementDefence>;
    /** When the attacks on its host land, or landed, whose result isn't saved yet. */
    unsavedAt: Array<Date>;
};

export type ReinforcementRepository = {
    insert(row: Reinforcement): Promise<void>;
    findById(id: string): Promise<Reinforcement | null>;
    /** The immutable sender and host ids, or an empty list if the base is not involved. */
    participantIds(id: string, involvingBaseId: string): Promise<Array<string>>;
    activeInvolving(baseIds: Array<string>): Promise<Array<Reinforcement>>;
    /**
     * The fights of each of these deployments, by its id. Read at one moment, so an attack that is
     * being saved meanwhile is in one of the two lists, and never in neither.
     */
    fightsOf(ids: Array<string>): Promise<ReadonlyMap<string, HostFights>>;
    /** Notes that the deployment has reached its host. */
    arrive(id: string): Promise<void>;
    /** Saves its recall, unless it has one; the caller holds the locks of both its bases. */
    recall(row: RecalledReinforcement): Promise<void>;
    prune(before: Date): Promise<number>;
};
