import type { RecalledReinforcement, Reinforcement } from "./reinforcement.js";

export type ReinforcementRepository = {
    insert(row: Reinforcement): Promise<void>;
    findById(id: string): Promise<Reinforcement | null>;
    /** The immutable sender and host ids, or an empty list if the base is not involved. */
    participantIds(id: string, involvingBaseId: string): Promise<Array<string>>;
    activeInvolving(baseIds: Array<string>): Promise<Array<Reinforcement>>;
    /** Notes that the deployment has reached its host. */
    arrive(id: string): Promise<void>;
    /** Saves its recall, unless it has one; the caller holds the locks of both its bases. */
    recall(row: RecalledReinforcement): Promise<void>;
    prune(before: Date): Promise<number>;
};
