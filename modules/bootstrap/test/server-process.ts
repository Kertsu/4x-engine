import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { onTestFinished, vi } from "vitest";

/** A server needs over a second of CPU time to start, which a busy machine spreads out. */
export const START_LIMIT = { timeout: 60_000, interval: 20 };

const entryPoint = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

/**
 * The built server in a process of its own, killed when the test ends if it still runs. Its event
 * freeze loop and its arrivals worker are off unless `environment` sets EVENT_FREEZE_POLL_SECONDS
 * or ARRIVALS_POLL_SECONDS, so that they open no transaction a test doesn't expect. It runs with
 * DEV_AUTH=true unless `environment` says otherwise, so that tests create accounts with
 * `POST /accounts`.
 */
export function spawnServer(databaseUrl: string, environment: Record<string, string> = {}) {
    const child = spawn(process.execPath, [entryPoint], {
        env: {
            DATABASE_URL: databaseUrl,
            CONTENT_PACK: contentPackDir,
            PORT: "0",
            EVENT_FREEZE_POLL_SECONDS: "0",
            ARRIVALS_POLL_SECONDS: "0",
            DEV_AUTH: "true",
            ...environment,
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<number | string | null>((resolve) =>
        child.once("close", (code, signal) => resolve(code ?? signal))
    );
    let ended = false;
    void exited.then(() => (ended = true));
    onTestFinished(async () => {
        child.kill("SIGKILL");
        await exited;
    });

    return {
        child,
        /** The exit code, or the signal that ended it. */
        exited,
        output: () => output,
        isRunning: () => child.exitCode === null && child.signalCode === null,
        /**
         * Waits up to a minute until it listens and takes requests: it listens before its pack is
         * active. Give the test longer. Returns its URL.
         */
        async listening(): Promise<string> {
            const address = /Server listening at http:\/\/127\.0\.0\.1:(\d+)/;
            // Running out of time is reported below, with what the server printed.
            await vi.waitUntil(() => ended || address.test(output), START_LIMIT).catch(() => {});
            const port = address.exec(output)?.[1];
            if (ended || !port) {
                const state = ended ? "has ended" : "is still running";
                throw new Error(
                    `The server doesn't listen. It ${state} and printed: ${output || "nothing"}`
                );
            }

            const url = `http://127.0.0.1:${port}`;
            const ready = async () =>
                ended ||
                (await fetch(`${url}/ready`).then(
                    ({ ok }) => ok,
                    () => false
                ));
            await vi.waitUntil(ready, START_LIMIT);

            return url;
        },
    };
}
