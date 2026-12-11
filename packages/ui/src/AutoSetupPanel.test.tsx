import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AutoSetupPanel, deriveSetupSteps } from "./AutoSetupPanel";

describe("deriveSetupSteps", () => {
  it("starts at the manifest step and marks the rest queued", () => {
    const s = deriveSetupSteps(null);
    expect(s.steps.map((x) => x.state)).toEqual(["active", "queued", "queued", "queued"]);
    expect(s.percent).toBeLessThan(10);
    expect(s.finished).toBe(false);
  });

  it("keeps earlier steps done while downloading and maps percent", () => {
    const s = deriveSetupSteps("download", 50);
    expect(s.steps.map((x) => x.state)).toEqual(["done", "active", "queued", "queued"]);
    // 4% + 50 * 0.76 ≈ 42%
    expect(s.percent).toBeGreaterThan(35);
    expect(s.percent).toBeLessThan(50);
    expect(s.caption).toContain("50%");
  });

  it("marks extract as the third step", () => {
    const s = deriveSetupSteps("extract");
    expect(s.steps.map((x) => x.state)).toEqual(["done", "done", "active", "queued"]);
    expect(s.percent).toBeGreaterThan(70);
  });

  it("finishes all steps on done", () => {
    const s = deriveSetupSteps("done");
    expect(s.steps.every((x) => x.state === "done")).toBe(true);
    expect(s.percent).toBe(100);
    expect(s.finished).toBe(true);
  });

  it("marks the current step as failed on error", () => {
    const s = deriveSetupSteps("error");
    expect(s.failed).toBe(true);
    expect(s.steps.some((x) => x.state === "error")).toBe(true);
  });
});

describe("AutoSetupPanel", () => {
  const steps = deriveSetupSteps("download", 30).steps;

  it("shows the step counter and status chips", () => {
    render(<AutoSetupPanel steps={steps} percent={42} caption="正在下载运行时… 30%" />);
    expect(screen.getByText("自动设置进行中")).toBeInTheDocument();
    expect(screen.getByText("1 / 4 步骤")).toBeInTheDocument();
    expect(screen.getByText("就绪")).toBeInTheDocument();
    // 进行中的那一步用「正在处理…」胶囊 + 跳动圆点
    expect(screen.getByText("正在处理…")).toBeInTheDocument();
    expect(screen.getAllByText("已排队")).toHaveLength(2);
    expect(screen.getByText("正在下载运行时… 30%")).toBeInTheDocument();
  });

  it("switches the heading to 完成 when every step is done", () => {
    const allDone = deriveSetupSteps("done").steps;
    render(<AutoSetupPanel steps={allDone} percent={100} caption="安装完成" />);
    expect(screen.getByText("自动设置完成")).toBeInTheDocument();
    expect(screen.getByText("4 / 4 步骤")).toBeInTheDocument();
  });

  it("renders the error and the note", () => {
    const failed = deriveSetupSteps("error").steps;
    render(
      <AutoSetupPanel
        steps={failed}
        percent={0}
        caption="安装失败"
        error="[SVC-5001] 下载失败"
        note="可以重试"
      />,
    );
    expect(screen.getByText(/SVC-5001/)).toBeInTheDocument();
    expect(screen.getByText("可以重试")).toBeInTheDocument();
  });
});
