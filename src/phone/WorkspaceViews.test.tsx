import type { ComponentProps } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFormFactor } from "@/platform/formFactor";
import { projectAt } from "./catalog";
import { ProjectRow, WorkspaceHome } from "./WorkspaceViews";
import type { PhoneHost, Workspace } from "@/platform/phoneWorkspace";

const desktop: PhoneHost = { id: "0123456789", name: "Studio", transport: "iroh", host: false, connected: true };
const server: PhoneHost = { id: "9876543210", name: "Orbit", transport: "ssh", host: true };
const studio: Workspace = {
  key: "studio-app",
  hostId: desktop.id,
  hostName: desktop.name,
  name: "app",
  displayPath: "~/app",
  path: "/users/dev/app",
  branch: "main",
  openedAtMs: null,
  transport: "iroh",
  pinned: false,
  open: true,
  synced: Date.now(),
};
const orbit: Workspace = {
  ...studio,
  key: "orbit-app",
  hostName: server.name,
  hostId: server.id,
  pinned: true,
  transport: "ssh",
};
const via: Workspace = {
  ...studio,
  key: "lab-app",
  hostName: "Lab",
  via: desktop.name,
  transport: "ssh",
  path: "ssh://lab/work/app",
  displayPath: "/work/app",
  open: false,
};

function home(overrides: Partial<ComponentProps<typeof WorkspaceHome>> = {}) {
  const props: ComponentProps<typeof WorkspaceHome> = {
    hosts: [desktop, server],
    workspaces: [studio, orbit, via],
    onOpen: vi.fn(),
    onCloseProject: vi.fn(),
    onPin: vi.fn(),
    onRemove: vi.fn(),
    onAdd: vi.fn(),
    onConnect: vi.fn(),
    onForget: vi.fn(),
    onRename: vi.fn(),
    onAllow: vi.fn(),
    onFolder: vi.fn(),
    ...overrides,
  };
  render(<WorkspaceHome {...props} />);
  return props;
}

beforeEach(() => {
  useFormFactor.setState({ formFactor: "phone", touch: true });
});
afterEach(() => {
  useFormFactor.setState({ formFactor: "desktop", touch: false });
  vi.restoreAllMocks();
});

it("shows inline hosts when no projects are saved and never guesses which same-named peer to connect to", () => {
  const first = { ...desktop, connected: false };
  const other = { ...first, id: "8765432190" };
  const { onConnect } = home({ hosts: [first, other, server], workspaces: [] });
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.getByText("Paired Computers")).toBeVisible();
  expect(screen.getByText("Direct Connections")).toBeVisible();
  expect(onConnect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Connect to Studio · 87654321/ }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(other);
});

it("offers projects for a live desktop and Connect for a disconnected host when no projects are saved", () => {
  const peer = { ...desktop, connected: true };
  const { onConnect } = home({
    hosts: [peer, server],
    workspaces: [],
  });
  expect(screen.getByRole("button", { name: "Connect to Orbit" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Projects on Studio" }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(peer);
});

it("shows local, bridged remote and direct projects with 1-tap host chips and contextual host strip (no Hosts tab)", () => {
  const viaP2p: Workspace = {
    ...studio,
    key: "thinkpad-app",
    hostName: "ThinkPad",
    via: desktop.name,
    transport: "iroh",
    path: "iroh://thinkpad/work/app",
    displayPath: "/work/app",
    open: false,
  };
  const onSyncHost = vi.fn();
  const { onConnect, onOpen, onAllow, onFolder } = home({
    workspaces: [studio, orbit, via, viaP2p],
    onSyncHost,
  });
  expect(screen.queryByRole("tablist")).toBeNull();

  const localRow = screen.getByRole("button", { name: /Open app on Studio/ });
  const bridgedRow = screen.getByRole("button", { name: /Open app on Lab via Studio/ });
  const bridgedP2pRow = screen.getByRole("button", { name: /Open app on ThinkPad via Studio/ });
  const directRow = screen.getByRole("button", { name: /Open app on Orbit/ });
  expect(localRow).toHaveTextContent("P2P · Studio");
  expect(bridgedRow).toHaveTextContent("SSH · Lab");
  expect(bridgedP2pRow).toHaveTextContent("P2P · ThinkPad");
  expect(directRow).toHaveTextContent("SSH · Orbit");

  // 1-hop rows show a single corner badge without a bridged hop icon;
  // 2-hop bridged rows show a connected twin-badge chain (P2P -> target) plus the hop icon.
  expect(localRow.querySelector("[data-remote-hops]")).toBeNull();
  expect(localRow.querySelector("[data-remote-hop]")).toBeNull();
  expect(directRow.querySelector("[data-remote-hops]")).toBeNull();
  expect(directRow.querySelector("[data-remote-hop]")).toBeNull();
  expect(bridgedRow.querySelector('[data-remote-hops="iroh->ssh"]')).not.toBeNull();
  expect(bridgedRow.querySelector("[data-remote-hop]")).not.toBeNull();
  expect(bridgedP2pRow.querySelector('[data-remote-hops="iroh->iroh"]')).not.toBeNull();
  expect(bridgedP2pRow.querySelector("[data-remote-hop]")).not.toBeNull();

  // No contextual host strip while "All" is selected across multiple hosts.
  expect(screen.queryByRole("button", { name: "Host details for Orbit" })).toBeNull();

  // 1-tap host chip filters projects and reveals the contextual host strip for that host.
  const chips = within(screen.getByRole("group", { name: "Filter hosts" }));
  fireEvent.click(chips.getByRole("button", { name: "Orbit" }));
  expect(screen.getByRole("button", { name: /Open app on Orbit/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Open app on Studio/ })).toBeNull();

  // Disconnected host strip offers Connect, Open Folder, and Host details.
  fireEvent.click(screen.getByRole("button", { name: "Connect to Orbit" }));
  expect(onSyncHost).toHaveBeenCalledExactlyOnceWith(server);
  fireEvent.click(screen.getByRole("button", { name: "Open folder on Orbit" }));
  expect(onFolder).toHaveBeenCalledExactlyOnceWith(server);

  // Connected host strip offers Refresh, Open Folder, and Host details.
  fireEvent.click(chips.getByRole("button", { name: "Studio" }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh Studio" }));
  expect(onSyncHost).toHaveBeenLastCalledWith(desktop);
  fireEvent.click(screen.getByRole("button", { name: "Host details for Studio" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /Projects/ }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(desktop);

  fireEvent.click(chips.getByRole("button", { name: "All" }));
  fireEvent.click(screen.getByRole("button", { name: /Open app on Lab via Studio/ }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(via);

  fireEvent.click(screen.getByRole("button", { name: /Actions for app on Lab via Studio/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Connect without Studio" }));
  expect(onAllow).toHaveBeenCalledExactlyOnceWith(via);
});

it("deduplicates bridged and direct P2P routes, hiding desktop downgrade while offering direct upgrade", () => {
  const peerId = "ab".repeat(32);
  const directPeer: PhoneHost = { id: peerId, name: "Orbit", transport: "iroh", host: true };
  const directCopy = projectAt(directPeer, "/work/checkout-api");
  const bridgedCopy: Workspace = {
    ...projectAt(desktop, `iroh://${peerId}/work/checkout-api`),
    hostName: "Orbit",
    open: true,
  };
  const { onOpen, onCloseProject } = home({
    hosts: [desktop, directPeer],
    workspaces: [bridgedCopy, directCopy],
  });

  // Single deduplicated row preferring direct route — no "Orbit (2)" duplicate.
  expect(screen.getAllByRole("button", { name: /Open checkout-api/ })).toHaveLength(1);
  expect(screen.queryByText(/Orbit \(2\)/)).toBeNull();
  const row = screen.getByRole("button", { name: /Open checkout-api on Orbit/ });
  expect(row).toHaveTextContent("P2P · Orbit");

  fireEvent.click(row);
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ hostId: peerId, path: "/work/checkout-api" }));

  // Already direct: never offer downgrading back through the desktop, while Close Project still works.
  fireEvent.click(screen.getByRole("button", { name: /Actions for checkout-api on Orbit/ }));
  expect(screen.queryByRole("menuitem", { name: /Route via/ })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Close Project…" }));
  expect(onCloseProject).toHaveBeenCalledExactlyOnceWith(bridgedCopy);
});

it("offers Open directly on a bridged active project when a direct P2P host is already saved", () => {
  const peerId = "ab".repeat(32);
  const directPeer: PhoneHost = { id: peerId, name: "Orbit", transport: "iroh", host: true };
  const directCopy = projectAt(directPeer, "/work/checkout-api");
  const bridgedCopy: Workspace = {
    ...projectAt(desktop, `iroh://${peerId}/work/checkout-api`),
    hostName: "Orbit",
    open: true,
  };
  const { onOpen } = home({
    hosts: [desktop, directPeer],
    workspaces: [bridgedCopy, directCopy],
    current: bridgedCopy,
  });

  fireEvent.click(screen.getByRole("button", { name: /Actions for checkout-api on Orbit via Studio/ }));
  expect(screen.queryByRole("menuitem", { name: /Connect without/ })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "Open directly on Orbit" }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(directCopy);
});

it("shows Back button and Current marker when opened from a warm project, and returns without reopening", () => {
  const onBack = vi.fn();
  const { onOpen } = home({ current: studio, previous: orbit, onBack });
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  expect(onBack).toHaveBeenCalledOnce();

  const currentRow = screen.getByRole("button", { name: /Open app on Studio.*Current/ });
  expect(currentRow).toHaveAttribute("aria-current", "true");
  fireEvent.click(currentRow);
  expect(onBack).toHaveBeenCalledTimes(2);
  expect(onOpen).not.toHaveBeenCalled();
});

it("shows both hops, offers direct access to the right remote, and can rename or forget the first hop offline", () => {
  const peer = { ...desktop, connected: true, relayed: true, rttMs: 19 };
  const { onRename, onForget, onAllow, onConnect } = home({
    hosts: [peer],
    workspaces: [studio, via],
  });
  const details = () => fireEvent.click(screen.getByRole("button", { name: "Host details for Studio" }));
  details();
  const dialog = within(screen.getByRole("dialog"));
  expect(dialog.getByText("Relay · 19 ms")).toBeVisible();
  expect(dialog.getByText("Lab")).toBeVisible();
  expect(dialog.getByText("SSH")).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: /Connect without Studio/ }));
  expect(onAllow).toHaveBeenCalledExactlyOnceWith(via);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  fireEvent(window, new Event("offline"));
  details();
  expect(screen.getByText("Saved connection")).toBeVisible();
  expect(screen.queryByText(/19 ms/)).toBeNull();
  fireEvent.change(screen.getByLabelText("Display name on this phone"), { target: { value: " Office " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(onRename).toHaveBeenCalledExactlyOnceWith(peer, "Office");
  details();
  fireEvent.click(screen.getByRole("button", { name: "Delete Connection…" }));
  expect(onForget).toHaveBeenCalledExactlyOnceWith(peer);
  expect(onConnect).not.toHaveBeenCalled();
});

it("does not make a missing project openable, but leaves local removal available", () => {
  const onRemove = vi.fn();
  const onOpen = vi.fn();
  render(<ProjectRow workspace={{ ...studio, missing: true }} onOpen={onOpen} onRemove={onRemove} />);
  expect(screen.getByRole("button", { name: /Open app on Studio.*Unavailable/ })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /Actions for app/ }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from Recent Projects" }));
  expect(onOpen).not.toHaveBeenCalled();
  expect(onRemove).toHaveBeenCalledOnce();
});

it("marks a closed Previous copy as recent and disambiguates matching host and project names", () => {
  const previous = { ...orbit, hostName: studio.hostName };
  const recent = { ...previous, open: false, pinned: false };
  const { onOpen } = home({
    hosts: [desktop, { ...server, name: desktop.name }],
    workspaces: [studio, recent],
    current: studio,
    previous,
  });
  const group = screen.getByText("Recent Projects").closest("section")!;
  fireEvent.click(within(group).getByRole("button", { name: /Studio · 98765432.*Previous/ }));
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: recent.key }));
});

it("distinguishes unnamed destinations and only shows paths for same-named checkouts on the same one", () => {
  const first = projectAt(desktop, "ssh://ssh-mxph1hzy-1/work/app");
  const copy = projectAt(desktop, "ssh://ssh-mxph1hzy-1/other/app");
  const second = projectAt(desktop, "ssh://ssh-mxph1hzy-2/work/app");
  const { onOpen } = home({
    hosts: [desktop],
    workspaces: [second, first, copy],
    current: studio,
  });
  const directRow = screen.getByRole("button", { name: /Open app on Studio/ });
  expect(directRow.querySelector("[data-remote-hops]")).toBeNull();
  expect(directRow.querySelector("[data-remote-hop]")).toBeNull();
  expect(screen.getByText("/work/app")).toBeVisible();
  expect(screen.getByText("/other/app")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox", { name: "Search projects or hosts" }), {
    target: { value: "Remote Server (2)" },
  });
  expect(screen.queryByText("/work/app")).toBeNull();
  const row = screen.getByRole("button", { name: /Open app on Remote Server \(2\) via Studio/ });
  expect(row).toHaveTextContent("SSH · Remote Server (2)");
  expect(row.querySelector('[data-remote-hops="iroh->ssh"]')).not.toBeNull();
  expect(row.querySelector("[data-remote-hop]")).not.toBeNull();
  fireEvent.click(row);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: second.key }));
});

it("filters projects by host and path and selects Previous by keyboard", async () => {
  const user = userEvent.setup();
  const { onOpen } = home({
    workspaces: [studio, via, orbit],
    current: studio,
    previous: orbit,
  });
  expect(screen.getByRole("button", { name: /Open app on Studio.*Current/ })).toHaveAttribute("aria-current", "true");
  expect(screen.getByText("Recent Projects")).toBeVisible();
  const search = screen.getByRole("textbox", { name: "Search projects or hosts" });
  await user.type(search, "Orbit /users/dev");
  expect(screen.queryByText("Current")).toBeNull();
  await user.keyboard("{ArrowDown}");
  expect(screen.getByRole("button", { name: /Open app on Orbit.*Previous/ })).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: orbit.key }));
});
