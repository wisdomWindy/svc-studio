import { describe, expect, it } from "vitest";
import { LOSS_COMPONENTS, lossComponent, parseLossComponent } from "./lossComponents";
import type { JobEvent } from "@/types";

function curveEvent(step: number, losses: number[]): JobEvent {
  return {
    id: `e${step}`,
    jobId: "j",
    seq: step,
    ts: new Date().toISOString(),
    level: "info",
    code: "CURVE",
    message: "",
    dataJson: JSON.stringify({ step, losses }),
  } as JobEvent;
}

describe("lossComponents", () => {
  it("maps mel/kl/disc to the upstream order [disc, gen, fm, mel, kl]", () => {
    expect(lossComponent("mel").index).toBe(3);
    expect(lossComponent("kl").index).toBe(4);
    expect(lossComponent("disc").index).toBe(0);
    expect(lossComponent("gen").index).toBe(1);
    expect(lossComponent("fm").index).toBe(2);
  });

  it("falls back to the first component for unknown keys", () => {
    expect(lossComponent("不存在").key).toBe(LOSS_COMPONENTS[0].key);
  });

  it("extracts the requested component from CURVE events", () => {
    const events = [
      curveEvent(200, [2.4, 2.5, 6.6, 21.0, 1.1]),
      curveEvent(400, [2.3, 2.6, 6.5, 20.5, 0.9]),
    ];
    const mel = parseLossComponent(events, "mel");
    expect(mel.map((p) => p.step)).toEqual([200, 400]);
    expect(mel.map((p) => p.value)).toEqual([21.0, 20.5]);

    const disc = parseLossComponent(events, "disc");
    expect(disc.map((p) => p.value)).toEqual([2.4, 2.3]);
  });

  it("ignores events without the component or with bad json", () => {
    const events = [
      curveEvent(1, [2.0, 2.0, 6.0, 20.0, 1.0]),
      { ...curveEvent(2, []), dataJson: JSON.stringify({ step: 2, losses: [] }) } as JobEvent,
      { ...curveEvent(3, []), dataJson: "{not json" } as JobEvent,
    ];
    const mel = parseLossComponent(events, "mel");
    expect(mel).toHaveLength(1);
    expect(mel[0]?.step).toBe(1);
  });

  it("sorts by step even when events arrive out of order", () => {
    const events = [curveEvent(400, [0, 0, 0, 20.0, 0]), curveEvent(200, [0, 0, 0, 21.0, 0])];
    expect(parseLossComponent(events, "mel").map((p) => p.step)).toEqual([200, 400]);
  });
});
