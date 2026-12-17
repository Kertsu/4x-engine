import { expect, it, vi } from "vitest";

import { spawnServer } from "./server-process.js";

vi.setConfig({ testTimeout: 60_000 });

/**
 * Nothing listens there, so a server that reached for its database would stop with a refused
 * connection instead of the message a test expects.
 */
const NO_DATABASE = "postgres://postgres@127.0.0.1:1/none";

it("refuses DEV_AUTH in production before it touches the database", async () => {
    const server = spawnServer(NO_DATABASE, { NODE_ENV: "production", DEV_AUTH: "true" });

    expect(await server.exited).toBe(1);
    expect(server.output()).toContain('DEV_AUTH must not be "true" with NODE_ENV=production');
    expect(server.output()).not.toContain("ECONNREFUSED");
});

it("refuses the fake identity provider in production before it touches the database", async () => {
    const server = spawnServer(NO_DATABASE, {
        NODE_ENV: "production",
        DEV_AUTH: "false",
        AUTH_SECRET: "s".repeat(32),
        IDENTITY_FAKE: "true",
    });

    expect(await server.exited).toBe(1);
    expect(server.output()).toContain('IDENTITY_FAKE must not be "true" with NODE_ENV=production');
    expect(server.output()).not.toContain("ECONNREFUSED");
});

it("refuses to boot without AUTH_SECRET unless DEV_AUTH is on", async () => {
    const server = spawnServer(NO_DATABASE, { DEV_AUTH: "false" });

    expect(await server.exited).toBe(1);
    expect(server.output()).toContain("AUTH_SECRET must be set unless DEV_AUTH is true");
    expect(server.output()).not.toContain("ECONNREFUSED");
});

it("boots with DEV_AUTH without AUTH_SECRET, as far as the database", async () => {
    const server = spawnServer(NO_DATABASE, { DEV_AUTH: "true" });

    expect(await server.exited).toBe(1);
    expect(server.output()).toContain("ECONNREFUSED");
});
