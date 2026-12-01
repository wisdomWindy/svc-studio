import { describe, expect, it } from "vitest";
import { isNoiseEvent, previewText, splitJobEvents } from "./jobEvents";
import type { JobEvent } from "@/types";

function ev(level: string, message: string, seq = 1): JobEvent {
  return {
    id: `e${seq}`,
    jobId: "j",
    seq,
    ts: new Date().toISOString(),
    level,
    code: null,
    message,
    dataJson: null,
  } as unknown as JobEvent;
}

describe("jobEvents", () => {
  it("hides debug by default and reports how many were folded", () => {
    const events = [ev("info", "分离人声…", 1), ev("debug", "x", 2), ev("error", "失败", 3)];
    const { visible, hiddenDebug } = splitJobEvents(events, false);
    expect(visible.map((e) => e.level)).toEqual(["info", "error"]);
    expect(hiddenDebug).toBe(1);
  });

  it("shows debug when the toggle is on", () => {
    const events = [ev("info", "a", 1), ev("debug", "b", 2)];
    const { visible, hiddenDebug } = splitJobEvents(events, true);
    expect(visible).toHaveLength(2);
    expect(hiddenDebug).toBe(0);
  });

  it("drops library noise even if it is an info line", () => {
    const events = [
      ev("info", "D:\\runtime\\Lib\\site-packages\\torch\\functional.py:730: UserWarning", 1),
      ev("info", "=====", 2),
      ev("info", "真实进度 52%", 3),
    ];
    const { visible } = splitJobEvents(events, true);
    expect(visible).toHaveLength(1);
    expect(visible[0]?.message).toContain("52%");
  });

  it("flags empty messages as noise", () => {
    expect(isNoiseEvent(ev("debug", "   "))).toBe(true);
  });

  it("flattens newlines and truncates preview text", () => {
    expect(previewText("a\nb   c")).toBe("a b c");
    const long = previewText("x".repeat(300), 20);
    expect(long).toHaveLength(21);
    expect(long.endsWith("…")).toBe(true);
  });
});
