import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const bootstrap = vi.fn();
const getSettings = vi.fn();
const setSetting = vi.fn();

vi.mock("@svc/core/backend", () => ({
  backend: {
    bootstrap: () => bootstrap(),
    getSettings: () => getSettings(),
    setSetting: (key: string, value: unknown) => setSetting(key, value),
    doctorReport: () => Promise.reject(new Error("测试未使用")),
    exportDiagnostics: () => Promise.reject(new Error("测试未使用")),
  },
}));

import { SettingsPage } from "./SettingsPage";

function renderPage() {
  return render(
    <MemoryRouter>
      <SettingsPage />
    </MemoryRouter>,
  );
}

describe("设置页 · 关闭窗口行为", () => {
  beforeEach(() => {
    bootstrap.mockReset();
    getSettings.mockReset();
    setSetting.mockReset();
    bootstrap.mockRejectedValue(new Error("测试无后端"));
    getSettings.mockResolvedValue({ values: {} });
    setSetting.mockResolvedValue(undefined);
  });

  it("没存过设置时默认「最小化到托盘」，并说明双击托盘可找回", async () => {
    renderPage();

    expect(await screen.findByRole("radio", { name: "最小化到托盘" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "直接退出" })).not.toBeChecked();
    expect(screen.getByText(/双击托盘图标/)).toBeTruthy();
  });

  it("存过 quit 时选中「直接退出」，并说明会先确认", async () => {
    getSettings.mockResolvedValue({ values: { close_behavior: "quit" } });
    renderPage();

    expect(await screen.findByRole("radio", { name: "直接退出" })).toBeChecked();
    expect(screen.getByText(/先确认再退出/)).toBeTruthy();
  });

  it("切换行为后写入 close_behavior", async () => {
    renderPage();
    const quit = await screen.findByRole("radio", { name: "直接退出" });

    fireEvent.click(quit);

    await waitFor(() => expect(setSetting).toHaveBeenCalledWith("close_behavior", "quit"));
    expect(screen.getByRole("radio", { name: "直接退出" })).toBeChecked();
    expect(screen.getByText(/先确认再退出/)).toBeTruthy();
  });

  it("保存失败时回滚选择并提示原设置仍在", async () => {
    setSetting.mockRejectedValue(new Error("IPC 不可用"));
    renderPage();
    const quit = await screen.findByRole("radio", { name: "直接退出" });

    fireEvent.click(quit);

    expect(await screen.findByText("关闭行为保存失败，已保持原设置。")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "最小化到托盘" })).toBeChecked();
  });
});
