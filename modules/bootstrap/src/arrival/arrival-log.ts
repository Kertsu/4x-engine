import type { ArrivalPass } from "@4x-engine/application";
import type { FastifyBaseLogger } from "fastify";

/**
 * Logs what passes of the arrivals worker met: every failed try of an arrival, which comes more
 * and more rarely (see ArrivalService), and due arrivals of kinds this server doesn't know, when
 * it looked for them, at most once a minute. Arrivals applied as they should be log nothing.
 */
export function arrivalLog(log: FastifyBaseLogger): (pass: ArrivalPass) => void {
    return ({ failures, unknownKinds }) => {
        for (const { arrival, error, tries, retryAt } of failures) {
            log.error(
                {
                    err: error,
                    arrivalId: arrival.id,
                    kind: arrival.kind,
                    dueAt: arrival.dueAt,
                    tries,
                    retryAt,
                },
                "an arrival failed; it and the later arrivals of its bases and map point wait"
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
