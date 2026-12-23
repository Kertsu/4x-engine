import type { ArrivalPass } from "@4x-engine/application";
import type { FastifyBaseLogger } from "fastify";

/**
 * Logs what passes of the arrivals worker met: every failed try of an arrival, which comes more
 * and more rarely (see ArrivalService), once for each arrival that keeps running past time limits
 * for minutes, each arrival ended safely after failing too often, kinds paused because many of
 * their arrivals fail, kinds whose resting arrivals were woken, arrivals left for later after a
 * database problem, and due arrivals of kinds this server doesn't know, when it looked for them,
 * at most once a minute. Arrivals applied as
 * they should be log nothing. Nothing of a player's is in it: arrivals by id, kind and time.
 */
export function arrivalLog(log: FastifyBaseLogger): (pass: ArrivalPass) => void {
    return ({ failures, ended, paused, woken, delayed, unknownKinds }) => {
        for (const failure of failures) {
            const { arrival, error, tries, retryAt, ending, timedOut, resting } = failure;
            const fields = {
                err: error,
                arrivalId: arrival.id,
                kind: arrival.kind,
                dueAt: arrival.dueAt,
                tries,
                retryAt,
                ending,
                resting,
            };
            if (failure.stuck) {
                log.error(
                    { ...fields, failingSince: failure.failingSince },
                    "an arrival keeps running past a time limit; it is never ended for that, and holds back its bases and map point: find out why, and cancel it if it has to go; see GET /admin/arrivals?failed=true"
                );
            } else if (timedOut) {
                log.warn(
                    fields,
                    "an arrival ran past a time limit; that is no try, and it is tried again"
                );
            } else {
                log.error(
                    fields,
                    ending
                        ? "an arrival failed to end safely; its bases get ARRIVAL_PENDING until it does"
                        : "an arrival failed; it and the later arrivals of its bases and map point wait"
                );
            }
        }
        for (const arrival of ended) {
            log.error(
                { arrivalId: arrival.id, kind: arrival.kind, dueAt: arrival.dueAt },
                "an arrival failed too often and was ended safely; see GET /admin/arrivals?failed=true"
            );
        }
        for (const { kind, failing } of paused) {
            log.error(
                { kind, failing },
                "so many arrivals of a kind fail that its code is at fault: none is ended, and those that have failed 6 times rest, and are tried again about every 5 minutes"
            );
        }
        for (const { kind, count, why } of woken) {
            log.info(
                { kind, count, why },
                why === "applied"
                    ? "an arrival of a paused kind that had failed was applied, so its kind works again: those resting are due now"
                    : "a kind's pause ran out: its resting arrivals are due now, and their tries count again"
            );
        }
        for (const { arrival, error } of delayed) {
            log.warn(
                { err: error, arrivalId: arrival.id, kind: arrival.kind },
                "an arrival met a database problem; it is tried again, and this is no try"
            );
        }
        if (unknownKinds.length > 0) {
            log.warn(
                { unknownKinds },
                "due arrivals of kinds this server doesn't know wait for a server that does"
            );
        }
    };
}
