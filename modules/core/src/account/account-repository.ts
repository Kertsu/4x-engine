import type { Account } from "./account.js";

export type AccountRepository = {
    create(account: Account): Promise<void>;
    findById(id: string): Promise<Account | null>;
};
