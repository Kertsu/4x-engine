import type { AccountBan } from "./account-ban.js";

export type AccountBanRepository = {
    add(ban: AccountBan): Promise<void>;
    /** The account's ban that is active at `at` (see `isBanActive`), or null. Takes no lock. */
    findActive(accountId: string, at: Date): Promise<AccountBan | null>;
    /** All bans of the account, active or not, newest first. */
    listByAccount(accountId: string): Promise<ReadonlyArray<AccountBan>>;
    /** Sets `liftedAt` of the ban (see `liftedAt`). */
    lift(id: string, at: Date): Promise<void>;
};
