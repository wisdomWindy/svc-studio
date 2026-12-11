import { NavLink, Outlet } from "react-router-dom";
import { useEffect, useState } from "react";
import { cn } from "@svc/ui/cn";
import { call, isTauri } from "@svc/core/api";
import type { Bootstrap } from "@svc/core/types";
import { NAV_ITEMS } from "./nav";
import { PipelineStrip } from "./PipelineStrip";
import { ConsentGate } from "@svc/ui/ConsentGate";
import { RuntimeGate } from "@svc/ui/RuntimeGate";
import { runProbe } from "@svc/core/probe";
import { backend } from "@svc/core/backend";

export function AppShell() {
  const [boot, setBoot] = useState<Bootstrap | null>(null);

  useEffect(() => {
    let alive = true;
    if (!isTauri()) {
      setBoot({
        appVersion: "0.1.0-dev",
        runtimeVersion: null,
        runtimeReady: false,
        pythonPath: "",
        dbVersion: 0,
        dataRoot: "(browser preview)",
        webview2Version: null,
        gpu: null,
        firstRun: true,
        probeMs: 5000,
        reconciledJobs: 0,
      });
      return;
    }
    call<Bootstrap>("bootstrap")
      .then((b) => alive && setBoot(b))
      .catch(() => alive && setBoot(null));
    return () => {
      alive = false;
    };
  }, []);

  // 运行时安装完成后刷新底栏状态（bootstrap 只在挂载时取一次会一直显示「未就绪」）
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    const refresh = () => {
      void backend
        .bootstrap()
        .then((next) => {
          if (alive) setBoot(next);
        })
        .catch(() => undefined);
    };
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen("runtime-progress", (event) => {
        const stage = (event.payload as { stage?: string }).stage;
        if (stage === "done") refresh();
      }).then((fn) => {
        unlisten = fn;
      }),
    );
    window.addEventListener("focus", refresh);
    return () => {
      alive = false;
      unlisten?.();
      window.removeEventListener("focus", refresh);
    };
  }, []);

  return (
    <div className="flex h-full bg-canvas">
      <a
        href="#main"
        className="sr-only rounded-md bg-surface px-3 py-1.5 text-[12px] text-ink focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:border focus:border-accent"
      >
        跳到主内容
      </a>
      <aside className="flex w-[220px] shrink-0 flex-col border-r border-line bg-surface">
        <div className="drag-region flex h-14 items-center gap-2 px-4">
          <img
            src="/app-icon.png"
            alt="SVC Studio"
            className="size-7 rounded-md"
            draggable={false}
          />
          <div className="no-drag">
            <div className="text-[13px] font-semibold leading-tight">SVC Studio</div>
            <div className="text-[11px] leading-tight text-muted">
              {boot ? `v${boot.appVersion}` : "启动中…"}
            </div>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-2 py-2" aria-label="主导航">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) =>
                cn(
                  "group mb-0.5 flex items-center gap-2.5 rounded-md px-2.5 py-2 text-[13px] transition-colors",
                  isActive
                    ? "bg-raised text-ink"
                    : "text-muted hover:bg-raised/60 hover:text-ink",
                )
              }
            >
              {({ isActive }) => (
                <>
                  <item.icon
                    className={cn("size-4", isActive ? "text-accent" : "text-muted")}
                    aria-hidden
                  />
                  <span className="flex-1">{item.label}</span>
                  <span className="hidden text-[10px] text-muted/70 group-hover:block">
                    {item.hint.split("、")[0]}
                  </span>
                </>
              )}
            </NavLink>
          ))}
        </nav>

        <NavLink to="/settings?donate=1" className="mx-2 mb-1 flex items-center gap-2 rounded-md px-2 py-1.5 text-[12px] text-muted transition hover:bg-raised hover:text-fg">
          <span aria-hidden>♥</span> 支持作者
        </NavLink>
        <div className="border-t border-line px-3 py-2 text-[11px] text-muted">
          <div className="truncate" title={boot?.dataRoot}>
            数据目录：{boot?.dataRoot ?? "—"}
          </div>
          <div className="truncate">
            运行时：{boot?.runtimeVersion ?? (boot?.runtimeReady ? "内置运行时已就绪" : "未就绪")}
            {boot?.gpu ? ` · ${boot.gpu.name} ${Math.round(boot.gpu.vramMb / 1024)}GB` : ""}
          </div>
        </div>
      </aside>

      <RuntimeGate onReady={() => undefined} />
      <ConsentGate onComplete={() => undefined} />
      <StartupProbe />
      <div className="flex min-w-0 flex-1 flex-col">
        <PipelineStrip />
        <main id="main" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto px-6 py-5 outline-none">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

/**
 * 仅当后端以 SVCSTUDIO_PROBE=1 启动时跑一次主线程延迟探针，并把结果落盘。
 * 正常启动完全不走这段代码，不影响冷启动预算。
 */
function StartupProbe() {
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const info = await backend.bootstrap();
        if (cancelled || !info.probe) return;
        const summary = await runProbe({
          durationMs: info.probeMs ?? 5000,
          intervalMs: 20,
          stress: () => backend.jobsSummary(),
        });
        if (!cancelled) await backend.saveProbeResult(summary);
      } catch {
        // 探针失败不影响应用
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}