import type { Account } from "./account.js";

export type AccountRepository = {
    create(account: Omit<Account, "refundCount">): Promise<void>;
    findById(id: string): Promise<Account | null>;
    recordRefund(id: string): Promise<void>;
};
