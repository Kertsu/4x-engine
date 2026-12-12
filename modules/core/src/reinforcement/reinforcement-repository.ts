import type { RecalledReinforcement, Reinforcement } from "./reinforcement.js";

export type ReinforcementRepository = {
    insert(row: Reinforcement): Promise<void>;
    findById(id: string): Promise<Reinforcement | null>;
    activeInvolving(colonyIds: string[]): Promise<Reinforcement[]>;
    recall(row: RecalledReinforcement): Promise<void>;
    prune(before: Date): Promise<number>;
};
