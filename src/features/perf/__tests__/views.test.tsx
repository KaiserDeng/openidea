import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import type { AppMetrics, HostMetrics } from "@/platform/ipc";
import { MemoryDetails, MemoryStatus } from "../MemoryStatus";
import { PerfOverlay } from "../PerfOverlay";
import { usePerf } from "../store";
import { perfActions } from "../actions";

const MB = 1024 * 1024;
const GB = 1024 * MB;

const localHost: HostMetrics = {
  cpuPercent: 28,
  cpuCores: 12,
  loadAverage: [2.1, 1.85, 1.4],
  memoryUsedBytes: 9 * GB,
  memoryTotalBytes: 16 * GB,
  netRxBytesPerSec: 1024,
  netTxBytesPerSec: 512,
  diskReadBytesPerSec: 0,
  diskWriteBytesPerSec: 0,
  diskAvailableBytes: 220 * GB,
  diskTotalBytes: 512 * GB,
  uptimeMs: 303_000,
  processes: [],
  externalProcesses: [],
};

afterEach(() => {
  usePerf.setState({ metrics: null, host: null, history: [], error: null, popupOpen: false, overlayOpen: false });
  clearMocks();
});

const metrics: AppMetrics = {
  rssBytes: 412 * MB,
  heapBytes: 300 * MB,
  totalMemoryBytes: 2048 * MB,
  uptimeMs: 303_000,
  startup: { processToMainMs: 40, processToSetupMs: 120, setupMs: 3.2, firstIpcMs: 640 },
  projects: 1,
  openDocuments: 4,
  indexFiles: 1234,
  indexSymbols: 56789,
  indexing: false,
  languageServers: 2,
  syntax: { documents: 4, trees: 2, treeTextBytes: 2 * MB, hits: 10, incrementalParses: 5, fullParses: 2 },
  memory: [
    { category: "app", label: "Backend", detail: null, pid: 10, processes: 1, bytes: 60 * MB, cpuPercent: 4.25 },
    {
      category: "app",
      label: "Web content",
      detail: "idea [dev@box]",
      pid: 11,
      processes: 1,
      bytes: 300 * MB,
      cpuPercent: 1,
    },
    {
      category: "languageServer",
      label: "jdtls",
      detail: "idea",
      pid: 20,
      processes: 2,
      bytes: 900 * MB,
      cpuPercent: 0,
    },
    { category: "process", label: "codelldb", detail: null, pid: 30, processes: 1, bytes: 30 * MB, cpuPercent: null },
  ],
};

describe("perf views", () => {
  it("renders memory details", () => {
    render(<MemoryDetails metrics={metrics} />);
    const openidea = screen.getByRole("group", { name: "OpenIDEA" });
    expect(openidea.textContent).toContain("360 MB");
    expect(openidea.textContent).toContain("Web content");
    expect(openidea.textContent).toContain("300 MB");
    const servers = screen.getByRole("group", { name: "Language servers" });
    expect(servers.textContent).toContain("jdtls");
    expect(servers.textContent).toContain("idea");
    expect(servers.textContent).toContain("900 MB");
    expect(screen.getByRole("group", { name: "Debug adapters & processes" }).textContent).toContain("codelldb");
    expect(screen.getByText("1.3 GB")).toBeTruthy();
    expect(screen.getByText("1,234 files · 56,789 symbols")).toBeTruthy();
    expect(screen.getByText("2 / 4 docs · 2M")).toBeTruthy();
    expect(screen.getByText("10 / 5 / 2")).toBeTruthy();
    expect(screen.getByText("640 ms")).toBeTruthy();
    expect(screen.getByText("Backend malloc in use")).toBeTruthy();
    expect(screen.getByText("40 ms")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Clear caches/ })).toBeTruthy();
    expect(openidea.textContent).toContain("5.3%");
    expect(servers.textContent).toContain("0%");
    expect(screen.getByTitle("idea [dev@box] · PID 11")).toBeTruthy();
    expect(screen.getByTitle("idea · PID 20 · 2 processes")).toBeTruthy();
    expect(screen.getByTitle("PID 10")).toBeTruthy();
  });

  it("ends language servers and processes, never OpenIDEA's own", async () => {
    const calls: [string, unknown][] = [];
    mockIPC((cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "end_process") return true;
      if (cmd === "app_metrics") return metrics;
    });
    render(<MemoryDetails metrics={metrics} />);
    expect(screen.queryByRole("button", { name: "End Process Backend" })).toBeNull();
    expect(screen.queryByRole("button", { name: "End Process Web content" })).toBeNull();
    expect(screen.getByRole("button", { name: "End Process codelldb" })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "End Process jdtls" })));
    expect(calls[0]).toEqual(["end_process", { pid: 20 }]);
    expect(calls.some(([cmd]) => cmd === "app_metrics")).toBe(true);
    clearMocks();
  });

  it("overlay is off by default and degrades without PerformanceObserver", async () => {
    const { container } = render(<PerfOverlay />);
    expect(container.textContent).toBe("");
    const toggle = perfActions().find((a) => a.id === "perf.toggleOverlay")!;
    await act(async () => void toggle.run({ ctx: {} }));
    expect(screen.getByLabelText("Performance overlay (dev diagnostics)")).toBeTruthy();
    await act(async () => void toggle.run({ ctx: {} }));
    expect(usePerf.getState().overlayOpen).toBe(false);
  });

  it("registers stable action ids", () => {
    expect(perfActions().map((a) => a.id)).toEqual([
      "perf.clearCaches",
      "perf.showMemory",
      "perf.toggleMemoryIndicator",
      "perf.toggleOverlay",
    ]);
  });

  it("renders local CPU/Memory sparkline cards and Disk capacity strip without remote-only chrome", () => {
    render(
      <MemoryDetails
        metrics={metrics}
        host={localHost}
        history={[
          { cpuPercent: 18, memoryPercent: 55 },
          { cpuPercent: 28, memoryPercent: 57.5 },
        ]}
      />,
    );

    const cpuCard = screen.getByRole("group", { name: "CPU" });
    expect(cpuCard.textContent).toContain("28%");
    expect(cpuCard.textContent).toContain("12 cores · load 2.10 · 1.85 · 1.40");
    expect(cpuCard.querySelector("svg path")).not.toBeNull();

    const memCard = screen.getByRole("group", { name: "Memory" });
    expect(memCard.textContent).toContain("9G / 16G");
    expect(memCard.textContent).toContain("56% · 7 GB free");
    expect(memCard.querySelector("svg path")).not.toBeNull();

    const diskStrip = screen.getByRole("group", { name: "Disk" });
    expect(diskStrip.textContent).toContain("292G / 512G");
    expect(diskStrip.textContent).toContain("220 GB free");

    // Local view omits remote-specific Network card, RTT badge and remote control buttons.
    expect(screen.queryByRole("group", { name: "Network" })).toBeNull();
    expect(screen.queryByText(/RTT/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop Backend" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload Environment" })).toBeNull();
  });

  it("shows micro-meter and low-disk badge on MemoryStatus pill and opens the resource dashboard", async () => {
    mockIPC((cmd) => {
      if (cmd === "app_metrics") return metrics;
      if (cmd === "host_metrics") return localHost;
      return null;
    });

    render(<MemoryStatus />);
    const pill = await screen.findByRole("button", { name: /System resources: OpenIDEA 360 MB/ });
    expect(pill.textContent).toContain("OpenIDEA 360M");
    expect(pill.textContent).not.toContain("Disk");
    expect(pill.getAttribute("aria-label")).toContain("CPU 28%");

    // Low disk space surfaces the Disk badge on the status bar pill.
    act(() => {
      usePerf.setState({ host: { ...localHost, diskAvailableBytes: 800 * MB, diskTotalBytes: 512 * GB } });
    });
    expect(pill.textContent).toContain("Disk");

    fireEvent.click(pill);
    const dialog = screen.getByRole("dialog", { name: "Resources & Diagnostics" });
    expect(within(dialog).getByRole("group", { name: "CPU" })).toBeTruthy();
    expect(within(dialog).getByRole("group", { name: "Memory" })).toBeTruthy();
    expect(within(dialog).getByRole("group", { name: "Disk" })).toBeTruthy();
  });
});
