/** Turns credentials into an account id. The dev implementation can be swapped for real auth. */
export type Authenticator = {
    issueToken(accountId: string): Promise<string>;
    /** Returns the account id, or null if the token is not valid. */
    verify(token: string): Promise<string | null>;
};
