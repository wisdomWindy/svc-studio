import { describe, expect, it } from "vitest";
import { deriveCleanPercent, deriveCleanSteps } from "./cleanModels";

describe("deriveCleanSteps", () => {
  it("marks installed steps done and the rest queued", () => {
    const steps = deriveCleanSteps(["dereverb", "deharmony"], ["dereverb"], null);
    expect(steps.map((s) => s.state)).toEqual(["done", "queued"]);
  });

  it("marks the downloading model as active", () => {
    const steps = deriveCleanSteps(
      ["dereverb", "deharmony"],
      [],
      { step: 100, total: 213, model: "dereverb" },
    );
    expect(steps.map((s) => s.state)).toEqual(["active", "queued"]);
  });

  it("handles all installed", () => {
    const steps = deriveCleanSteps(["dereverb", "deharmony"], ["dereverb", "deharmony"], null);
    expect(steps.every((s) => s.state === "done")).toBe(true);
  });
});

describe("deriveCleanPercent", () => {
  it("is 0 when nothing installed and no progress", () => {
    expect(deriveCleanPercent(["dereverb", "deharmony"], [], null)).toBe(0);
  });

  it("counts finished models", () => {
    expect(deriveCleanPercent(["dereverb", "deharmony"], ["dereverb"], null)).toBe(50);
  });

  it("adds the in-flight fraction of the current model", () => {
    // 第一个下到一半：0.5 / 2 = 25%
    expect(
      deriveCleanPercent(["dereverb", "deharmony"], [], { step: 106, total: 213, model: "dereverb" }),
    ).toBe(25);
  });

  it("reaches 100 when everything is installed", () => {
    expect(deriveCleanPercent(["dereverb", "deharmony"], ["dereverb", "deharmony"], null)).toBe(100);
  });
});
