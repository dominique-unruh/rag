import { describe, expect, it, vi } from "vitest";
import { installInterruptHandler, StopController } from "../../src/shared/stop.ts";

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

describe("installInterruptHandler", () => {
  it("treats SIGINTs right after the first as the same key press (relayed by npm/tsx)", () => {
    let t = 0;
    const messages: string[] = [];
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const { signal, dispose } = installInterruptHandler({ write: (m) => void messages.push(m), now: () => t });
    try {
      process.emit("SIGINT", "SIGINT");
      t = 50;
      process.emit("SIGINT", "SIGINT"); // relayed copy
      expect(signal.requested).toBe(true);
      expect(exit).not.toHaveBeenCalled();
      t = 2000;
      process.emit("SIGINT", "SIGINT"); // a real second press
      expect(exit).toHaveBeenCalledWith(130);
      expect(messages).toHaveLength(2);
    } finally {
      dispose();
      exit.mockRestore();
    }
  });
});
