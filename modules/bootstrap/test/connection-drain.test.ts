import { connect } from "node:net";
import { setImmediate } from "node:timers/promises";

import fastify from "fastify";
import { expect, it, onTestFinished } from "vitest";

import { drainConnections } from "../src/shutdown/connection-drain.js";

it.each(["before", "after"] as const)(
    "closes a connection made during a slow preClose hook added %s it",
    async (order) => {
        const app = fastify();
        const hookStarted = Promise.withResolvers<void>();
        const hookMayEnd = Promise.withResolvers<void>();
        const addSlowHook = () =>
            app.addHook("preClose", async () => {
                hookStarted.resolve();
                await hookMayEnd.promise;
            });
        if (order === "before") {
            addSlowHook();
        }
        drainConnections(app);
        if (order === "after") {
            addSlowHook();
        }
        await app.listen({ host: "127.0.0.1", port: 0 });
        const port = app.addresses()[0]?.port ?? 0;

        const closing = app.close();
        await hookStarted.promise;
        // So that whatever the drain does right away is behind it.
        await setImmediate();
        const accepted = new Promise((resolve) => app.server.once("connection", resolve));
        const idle = connect({ host: "127.0.0.1", port });
        onTestFinished(() => void idle.destroy());
        const ended = new Promise((resolve) => idle.once("close", resolve));
        // The server may take it or refuse it, but must not wait for it.
        await Promise.race([accepted, new Promise((resolve) => idle.once("error", resolve))]);
        hookMayEnd.resolve();

        await closing;
        await ended;
        expect(app.server.listening).toBe(false);
    }
);

it("sends the rest of a large answer during a slow preClose hook", async () => {
    // More than the system buffers of a connection hold, so most of it waits in the server.
    const answer = "x".repeat(64 * 1024 * 1024);
    const app = fastify();
    const hookStarted = Promise.withResolvers<void>();
    const hookMayEnd = Promise.withResolvers<void>();
    app.get("/large", () => answer);
    drainConnections(app);
    app.addHook("preClose", async () => {
        hookStarted.resolve();
        await hookMayEnd.promise;
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const client = connect({ host: "127.0.0.1", port: app.addresses()[0]?.port ?? 0 });
    onTestFinished(() => void client.destroy());
    client.on("error", () => {});
    let received = 0;
    const started = new Promise<void>((resolve) => {
        client.on("data", (chunk: Buffer) => {
            if (received === 0) {
                client.pause();
                resolve();
            }
            received += chunk.length;
        });
    });
    const ended = new Promise((resolve) => client.once("close", resolve));
    client.write("GET /large HTTP/1.1\r\nhost: localhost\r\n\r\n");
    await started;

    const closing = app.close();
    await hookStarted.promise;
    await setImmediate();
    client.resume();
    // The drain closes the connection once the answer is out, while the hook still runs.
    await ended;
    hookMayEnd.resolve();

    await closing;
    expect(received).toBeGreaterThan(answer.length);
});
