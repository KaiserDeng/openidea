/** Memory breakdown from `AppMetrics.memory`: totals per group and the popup sections. */
import type { AppMetrics, MemoryCategory, ProcessChild, ProcessMemory } from "@/platform/ipc";
import { formatBytes, formatPercent, formatSize } from "./format";

export interface MemorySummary {
  /** Backend + its WebView processes. */
  app: number | null;
  languageServers: number | null;
  agents: number | null;
  processes: number | null;
  total: number | null;
}

function sum(rows: ProcessMemory[]): number | null {
  const known = rows.filter((r) => r.bytes != null);
  return known.length ? known.reduce((n, r) => n + r.bytes!, 0) : null;
}

const byCategory = (rows: ProcessMemory[], c: MemoryCategory) => rows.filter((r) => r.category === c);

export function summarizeMemory(m: Pick<AppMetrics, "memory" | "rssBytes"> | null): MemorySummary {
  const rows = m?.memory ?? [];
  const app = sum(byCategory(rows, "app")) ?? m?.rssBytes ?? null;
  const languageServers = sum(byCategory(rows, "languageServer"));
  const agents = sum(byCategory(rows, "agent"));
  const processes = sum(byCategory(rows, "process"));
  const parts = [app, languageServers, agents, processes].filter((n): n is number => n != null);
  return { app, languageServers, agents, processes, total: parts.length ? parts.reduce((a, b) => a + b, 0) : null };
}

/** Status bar text: `OpenIDEA 560M` (no denominator: there is no heap limit to compare with). */
export function indicatorLabel(s: MemorySummary): string {
  return s.app == null ? "OpenIDEA –" : `OpenIDEA ${formatBytes(s.app)}`;
}

/** Status bar tooltip: `OpenIDEA 560 MB · language servers 1.1 GB · agents 320 MB · processes 80 MB`. */
export function indicatorTooltip(s: MemorySummary): string {
  const parts = [`OpenIDEA ${formatSize(s.app)}`];
  if (s.languageServers != null) parts.push(`language servers ${formatSize(s.languageServers)}`);
  if (s.agents != null) parts.push(`agents ${formatSize(s.agents)}`);
  if (s.processes != null) parts.push(`processes ${formatSize(s.processes)}`);
  return parts.join(" · ");
}

export interface BreakdownChild {
  pid: number;
  label: string;
  detail: string | null;
  value: string;
  cpu: string;
  isSelf: boolean;
  /** Descendant processes inside an endable parent row may be ended individually. */
  endable: boolean;
}

export interface BreakdownRow {
  key: string;
  label: string;
  /** Project, task, windows, run kind… */
  detail: string | null;
  value: string;
  cpu: string;
  pid: number;
  processes: number;
  /** A language server, agent, run, terminal or other child the user may end (never OpenIDEA's own processes). */
  endable: boolean;
  /** Per-process breakdown when `processes > 1` (root process + top descendants). */
  children: BreakdownChild[];
  /** Number of additional processes omitted when the tree exceeds the per-row cap. */
  hiddenChildren: number;
}

export interface BreakdownSection {
  title: string;
  total: string;
  cpu: string;
  rows: BreakdownRow[];
}

function cpuSum(rows: ProcessMemory[]): number | null {
  const known = rows.filter((r) => r.cpuPercent != null);
  return known.length ? known.reduce((n, r) => n + r.cpuPercent!, 0) : null;
}

const SECTIONS: Array<{ kind: MemoryCategory; title: string }> = [
  { kind: "app", title: "OpenIDEA" },
  { kind: "languageServer", title: "Language servers" },
  { kind: "agent", title: "Agents" },
  { kind: "process", title: "Debug adapters & processes" },
];

function mapChild(child: ProcessChild, parentEndable: boolean): BreakdownChild {
  const isSelf = Boolean(child.isSelf);
  return {
    pid: child.pid,
    label: child.label,
    detail: child.detail ?? null,
    value: formatSize(child.bytes),
    cpu: formatPercent(child.cpuPercent),
    isSelf,
    endable: parentEndable && !isSelf,
  };
}

/** Popup sections, one per non-empty category, rows in backend order. */
export function memorySections(rows: ProcessMemory[]): BreakdownSection[] {
  return SECTIONS.flatMap(({ kind, title }) => {
    const items = byCategory(rows, kind);
    if (!items.length) return [];
    const endable = kind !== "app";
    return [
      {
        title,
        total: formatSize(sum(items)),
        cpu: formatPercent(cpuSum(items)),
        rows: items.map((r, i) => {
          const children = (r.children ?? []).map((c) => mapChild(c, endable));
          const hiddenChildren = children.length > 0 ? Math.max(0, r.processes - children.length) : 0;
          return {
            key: `${kind}:${i}:${r.label}`,
            label: r.label,
            detail: r.detail,
            value: formatSize(r.bytes),
            cpu: formatPercent(r.cpuPercent),
            pid: r.pid,
            processes: r.processes,
            endable,
            children,
            hiddenChildren,
          };
        }),
      },
    ];
  });
}
