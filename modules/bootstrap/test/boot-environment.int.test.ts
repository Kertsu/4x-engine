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

it("refuses to boot with an App Store key it can't read, before it touches the database", async () => {
    const server = spawnServer(NO_DATABASE, {
        DEV_AUTH: "true",
        APP_STORE_BUNDLE_ID: "com.example.game",
        APP_STORE_ISSUER_ID: "57246542-96fe-1a63-e053-0824d011072a",
        APP_STORE_KEY_ID: "2X9R4HXF34",
        APP_STORE_PRIVATE_KEY: "/Qzvxmarker/AuthKey.p8",
    });

    expect(await server.exited).toBe(1);
    expect(server.output()).toContain("APP_STORE_PRIVATE_KEY must be the path of a private key");
    expect(server.output()).not.toContain("Qzvxmarker");
    expect(server.output()).not.toContain("ECONNREFUSED");
});

it("refuses to boot with an FCM key it can't read, before it touches the database", async () => {
    const server = spawnServer(NO_DATABASE, {
        FCM_SERVICE_ACCOUNT_KEY: "/Qzvxmarker/service-account.json",
    });

    expect(await server.exited).toBe(1);
    expect(server.output()).toContain(
        "FCM_SERVICE_ACCOUNT_KEY must point to a valid service-account JSON key: the file is missing or can't be read"
    );
    expect(server.output()).not.toContain("Qzvxmarker");
    expect(server.output()).not.toContain("ECONNREFUSED");
});
