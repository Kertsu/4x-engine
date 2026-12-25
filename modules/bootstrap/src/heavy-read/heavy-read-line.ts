import { AsyncLocalStorage } from "node:async_hooks";
import type { ServerResponse } from "node:http";

import { ServerBusy, type BusyReason } from "@4x-engine/core";
import type { FastifyInstance } from "fastify";

import type { Queue } from "../background/one-at-a-time.js";
import type { Slots } from "../shared/slots.js";

/** The connections that background work may hold at once: one in each of its two lanes. */
const BACKGROUND_CONNECTIONS = 2;

/**
 * How many heavy reads may hold a connection at once, all kinds together: half of what background
 * work leaves of the pool, so that at least as many are left for players' actions and every other
 * request. That is 4 of the default 10, and 0 of the smallest pool, 3, whose last connection is for
 * those: there heavy reads take turns with a lane of the background work.
 */
export function heavyReadPlaces(poolSize: number): number {
    return Math.max(0, Math.floor((poolSize - BACKGROUND_CONNECTIONS) / 2));
}

/**
 * Where heavy reads wait for one of `places`, first come first served and without a connection, so
 * that however many players ask for one at once, the rest of the pool is left for the others.
 *
 * A read waits here before its unit of work begins, never inside one, and starts no other unit
 * inside: that would wait for a place while it holds one.
 */
export class HeavyReadLine {
    /** The answer that the request in progress is about to send. */
    private readonly answers = new AsyncLocalStorage<ServerResponse>();

    constructor(
        private readonly places: Slots,
        /** How long a read waits for its place: as long as any request for a connection. */
        private readonly waitMs: number
    ) {}

    /** Lets the line know who asks, for every request of `app`. */
    follow(app: FastifyInstance): void {
        app.addHook("onRequest", (_request, reply, done) => this.answers.run(reply.raw, done));
    }

    /**
     * Starts a read once a place is free. Throws `SERVER_BUSY`, and never starts it, when none is
     * in time, or when the client hangs up first.
     */
    readonly inTurn: Queue = async (start) => {
        const wait = new AbortController();
        const giveUp = (reason: BusyReason) => wait.abort(new ServerBusy(reason, undefined));
        const timer = setTimeout(() => giveUp("heavy_read_limit"), this.waitMs);
        const answer = this.answers.getStore();
        const onHangUp = () => giveUp("hung_up");
        answer?.once("close", onHangUp);
        const endWait = () => {
            clearTimeout(timer);
            answer?.off("close", onHangUp);
        };
        if (answer?.destroyed) {
            onHangUp();
        }

        try {
            return await this.places.run(wait.signal, () => {
                endWait();
                return start();
            });
        } finally {
            endWait();
        }
    };
}
