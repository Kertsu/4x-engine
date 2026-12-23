import Fastify from "fastify";
import { expect, it, vi } from "vitest";

import { refundLog } from "../src/receipt/refund-log.js";

it("tells of an outage once per reason, and when it is over", () => {
    const { log } = Fastify();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const info = vi.spyOn(log, "info").mockImplementation(() => undefined);
    const { onPolled } = refundLog(() => log);

    onPolled("app-store");
    expect(info).not.toHaveBeenCalled();

    // The reasons take turns, as those of a store in trouble do.
    for (let pass = 0; pass < 10; pass++) {
        onPolled("app-store", new Error(pass % 2 ? "HTTP 500" : "no answer"));
        onPolled("google-play");
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(info).not.toHaveBeenCalled();

    onPolled("app-store");
    onPolled("app-store");
    expect(info).toHaveBeenCalledTimes(1);

    onPolled("app-store", new Error("HTTP 500"));
    expect(warn).toHaveBeenCalledTimes(3);
});

it("tells once of a refund that the store took back too late", () => {
    const { log } = Fastify();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const { onReversed } = refundLog(() => log);
    const receipt = {
        provider: "app-store",
        transactionId: "1",
        accountId: "account",
        baseId: "base",
        productId: "pack",
    };

    onReversed(receipt);
    onReversed(receipt);
    onReversed({ ...receipt, transactionId: "2" });

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toEqual(receipt);
});
