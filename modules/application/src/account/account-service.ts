import { randomUUID } from "node:crypto";

import type { Authenticator, Clock, UnitOfWork } from "@4x-engine/core";

/** A new account and the token it signs in with. */
export type CreatedAccount = { accountId: string; token: string };

/** Responsible for player accounts and their sign-in tokens. */
export class AccountService {
    constructor(
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly authenticator: Authenticator
    ) {}

    async createAccount(name: string): Promise<CreatedAccount> {
        const account = { id: randomUUID(), name, createdAt: this.clock.now() };

        await this.unitOfWork.run((repositories) => repositories.accounts.create(account));

        return { accountId: account.id, token: await this.authenticator.issueToken(account.id) };
    }

    /** The account a token signs in, or null if the token is not valid. */
    authenticate(token: string): Promise<string | null> {
        return this.authenticator.verify(token);
    }
}
