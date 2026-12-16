import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { expect, onTestFinished } from "vitest";

import { WAIT } from "./test-database.js";

const entryPoint = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

/** The built server in a process of its own, killed when the test ends if it still runs. */
export function spawnServer(databaseUrl: string, environment: Record<string, string> = {}) {
    const child = spawn(process.execPath, [entryPoint], {
        env: { DATABASE_URL: databaseUrl, CONTENT_PACK: contentPackDir, PORT: "0", ...environment },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<number | string | null>((resolve) =>
        child.once("close", (code, signal) => resolve(code ?? signal))
    );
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
        /** Waits until it listens. Returns its URL. */
        async listening(): Promise<string> {
            const address = /Server listening at http:\/\/127\.0\.0\.1:(\d+)/;
            await expect.poll(() => output, WAIT).toMatch(address);

            return `http://127.0.0.1:${address.exec(output)![1]}`;
        },
    };
}
