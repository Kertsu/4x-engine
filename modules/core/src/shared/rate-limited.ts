import { DomainError } from "./domain-error.js";

/**
 * A request refused because its sender used up a limit of the server, such as the requests or
 * the new accounts an address may have. Nothing was saved. The client may send it again after
 * `retryAfterSeconds`, when the limit has room again for whoever is first.
 */
export class RateLimited extends DomainError {
    constructor(readonly retryAfterSeconds: number) {
        super(
            "RATE_LIMITED",
            "rate_limited",
            `too many requests; try again in ${retryAfterSeconds} seconds`
        );
    }
}
