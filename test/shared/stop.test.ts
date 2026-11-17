import { describe, expect, it } from "vitest";
import { StopController } from "../../src/shared/stop.ts";

describe("StopController", () => {
  it("starts unrequested and resolves whenRequested once requested", async () => {
    const stop = new StopController();
    expect(stop.requested).toBe(false);
    stop.request();
    stop.request(); // idempotent
    expect(stop.requested).toBe(true);
    await expect(stop.whenRequested).resolves.toBeUndefined();
  });
});
