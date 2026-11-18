import { describe, expect, it } from "vitest";
import { consoleLogger } from "../../src/shared/log.ts";
import { formatCount, formatDuration, remainingMs } from "../../src/shared/progress.ts";

function stream(isTTY: boolean) {
  const out: string[] = [];
  return { out, s: { isTTY, columns: 40, write: (t: string) => void out.push(t) } };
}

describe("consoleLogger status line", () => {
  it("on a terminal, redraws the status in place and keeps it below other output", () => {
    const { out, s } = stream(true);
    let t = 0;
    const log = consoleLogger({ stream: s, now: () => t });
    log.status("1 of 3");
    t = 100;
    log.status("2 of 3"); // throttled: not drawn yet
    log.info("hello");
    log.status(undefined);
    expect(out).toEqual(["\r\x1b[K1 of 3", "\r\x1b[K", "hello\n", "\r\x1b[K2 of 3", "\r\x1b[K"]);
  });

  it("cuts the status to the terminal width", () => {
    const { out, s } = stream(true);
    consoleLogger({ stream: s }).status("x".repeat(100));
    expect(out[0]).toBe(`\r\x1b[K${"x".repeat(38)}…`);
  });

  it("without a terminal, prints the status as a line at most every interval", () => {
    const { out, s } = stream(false);
    let t = 0;
    const log = consoleLogger({ stream: s, now: () => t, statusIntervalMs: 1000 });
    log.status("a");
    t = 500;
    log.status("b");
    t = 1500;
    log.status("c");
    log.status(undefined);
    log.warn("w");
    expect(out).toEqual(["a\n", "c\n", "warning: w\n"]);
  });
});

describe("progress formatting", () => {
  it("formats counts and durations", () => {
    expect(formatCount(31179)).toBe("31,179");
    expect(formatDuration(40_000)).toBe("40 s");
    expect(formatDuration(12 * 60_000)).toBe("12 min");
    expect(formatDuration(190 * 60_000)).toBe("3 h 10 min");
    expect(formatDuration(52 * 3_600_000)).toBe("2 d 4 h");
  });

  it("estimates the remaining time only with enough data", () => {
    expect(remainingMs(2, 100, 60_000)).toBeUndefined();
    expect(remainingMs(10, 100, 5_000)).toBeUndefined();
    expect(remainingMs(10, 100, 60_000)).toBe(540_000);
  });
});
