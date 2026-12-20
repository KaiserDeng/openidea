import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { formatTimestamp } from "@/platform/dateFormat";
import { tx, useTx } from "@/platform/i18n";
import type { RemoteTarget } from "@/platform/ipc";
import { parseRemoteLocation, remoteLocation } from "@/platform/remote";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  Input,
  MenuList,
  SearchField,
  T,
  listNavigate,
  useSheetNav,
  type MenuItem,
} from "@/ui";
import { openLayer } from "@/ui/popupState";
import { ProjectBadge, RemoteKindTag } from "@/workbench/ProjectBadge";
import mobile from "@/workbench/mobile/MobileShell.module.css";
import { hostLabels, isPairedDesktop, type PhoneHost, type Workspace } from "@/platform/phoneWorkspace";
import { canonicalizeWorkspaces, type WorkspaceGroup } from "./catalog";
import gate from "./PhoneGate.module.css";
import styles from "./WorkspaceViews.module.css";

interface HomeProps {
  hosts: readonly PhoneHost[];
  workspaces: readonly Workspace[];
  workspaceGroups?: readonly WorkspaceGroup[];
  current?: Workspace | null;
  previous?: Workspace | null;
  initialHostId?: string;
  onBack?: () => void;
  onOpen: (w: Workspace) => void;
  onCloseProject?: (w: Workspace) => void;
  onPin: (w: Workspace, alternates?: readonly Workspace[]) => void;
  onRemove: (w: Workspace, alternates?: readonly Workspace[]) => void;
  onAdd: () => void;
  onConnect: (host: PhoneHost) => void;
  onSyncHost?: (host: PhoneHost) => void;
  onForget: (host: PhoneHost) => void;
  onRename: (host: PhoneHost, name: string) => void;
  onAllow: (w: Workspace) => void;
  onFolder: (host: PhoneHost) => void;
}

function subscribeOnline(update: () => void) {
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  return () => {
    window.removeEventListener("online", update);
    window.removeEventListener("offline", update);
  };
}

function useOnline() {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine);
}

export { hostLabels };

export function locationOf(w: Workspace, labels?: ReadonlyMap<string, string>, name = w.hostName) {
  const first = labels?.get(w.hostId) ?? w.via ?? name;
  return w.via ? tx`${name} via ${first}` : first;
}

/** Two different servers on a single computer are separate destinations, even if both have the same name. */
function destination(w: Workspace) {
  if (!w.via) return w.hostId;
  const target = parseRemoteLocation(w.path)?.target;
  return target ? JSON.stringify([w.hostId, target]) : w.key;
}

function matches(w: Workspace, query: string, location: string) {
  if (!query) return true;
  const text = [w.name, transportName(transportOf(w)), location, w.displayPath, w.path].join(" ").toLowerCase();
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((part) => text.includes(part));
}

function saved(synced?: number) {
  return synced ? tx`Saved ${formatTimestamp(synced)}` : tx("Saved on this phone");
}

function connection(host: PhoneHost, online: boolean, showLatency = false) {
  if (!online) return tx("Offline");
  if (!host.connected) return host.synced ? saved(host.synced) : tx("Not connected");
  const route = host.relayed === undefined ? tx("Connected") : host.relayed ? tx("Relay") : tx("Direct");
  if (!showLatency || host.rttMs === undefined) return route;
  const ms = host.rttMs || "<1";
  return [route, tx`${ms} ms`].join(" · ");
}

export function transportOf(w: Workspace) {
  return parseRemoteLocation(w.path)?.target.kind ?? w.transport;
}

export function transportName(kind: RemoteTarget["kind"]) {
  if (kind === "devContainer") return tx("Dev Container");
  return kind === "iroh" ? "P2P" : kind.toUpperCase();
}

export function workspaceLabel(w: Workspace, name = w.hostName) {
  return `${transportName(transportOf(w))} · ${name}`;
}

/** Disambiguate before searching. Neither a display name nor a transport is a routing key. */
export function projectLabels(projects: readonly Workspace[], hosts?: ReadonlyMap<string, string>) {
  const routes = new Map<string, Workspace>();
  const byName = new Map<string, string[]>();
  const checkouts = new Map<string, number>();
  const checkout = (w: Workspace) => JSON.stringify([destination(w), w.name]);
  for (const w of projects) {
    const key = checkout(w);
    checkouts.set(key, (checkouts.get(key) ?? 0) + 1);
    const id = destination(w);
    if (routes.has(id)) continue;
    routes.set(id, w);
    const name = workspaceLabel(w);
    const ids = byName.get(name);
    if (ids) ids.push(id);
    else byName.set(name, [id]);
  }
  const labels = new Map<string, { name: string; location: string; label: string }>();
  for (const ids of byName.values()) {
    ids.sort();
    ids.forEach((id, index) => {
      const w = routes.get(id)!;
      const showVia = ids.length > 1 && w.via && ids.every((other) => other === id || routes.get(other)!.via !== w.via);
      const name = ids.length === 1 || showVia ? w.hostName : `${w.hostName} (${index + 1})`;
      const location = locationOf(w, hosts, name);
      labels.set(id, { name, location, label: workspaceLabel(w, showVia ? location : name) });
    });
  }
  const route = (w: Workspace) => labels.get(destination(w))!;
  return {
    routes,
    route,
    row(w: Workspace) {
      const { label, location } = route(w);
      return { routeLabel: label, location, showPath: (checkouts.get(checkout(w)) ?? 0) > 1 };
    },
    matches: (w: Workspace, query: string) => matches(w, query, route(w).location),
  };
}

function directCandidate(w: Workspace) {
  const kind = transportOf(w);
  return !!w.via && (kind === "ssh" || kind === "iroh");
}

export function Transport({ kind }: { kind: RemoteTarget["kind"] }) {
  return <RemoteKindTag kind={kind} label={transportName(kind)} />;
}

export function Sheet({ title, onDismiss, children }: { title: string; onDismiss: () => void; children: ReactNode }) {
  return (
    <Dialog
      open
      phoneBottomSheet
      dismissOnBackdrop
      blockWorkbenchShortcuts
      title={title}
      buttons={[{ label: "Close", role: "cancel" }]}
      onClose={onDismiss}
      className={styles.sheet}
    >
      {children}
    </Dialog>
  );
}

export function WorkspaceActions({
  title,
  items,
  icon,
  value,
  pressed,
  disabled,
  description,
}: {
  title: string;
  items: MenuItem[];
  icon?: string;
  value?: string;
  pressed?: boolean;
  disabled?: boolean;
  description?: string;
}) {
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const dismiss = () => setOpener(null);
  // MenuList moves focus in layout, before Dialog can remember the trigger.
  useEffect(() => () => opener?.focus({ preventScroll: true }), [opener]);
  const trigger = {
    title,
    disabled,
    "aria-expanded": !!opener,
    "aria-haspopup": "dialog" as const,
    onClick: (event: MouseEvent<HTMLButtonElement>) => setOpener(event.currentTarget),
  };
  return (
    <>
      {icon ? (
        <IconButton {...trigger} icon={icon} iconSize={19} pressed={pressed} />
      ) : (
        <Button {...trigger} variant="ghost" className={styles.filter}>
          <span className={styles.ellipsis}>{value}</span>
          <Icon name="chevron-down" size={14} />
        </Button>
      )}
      {opener && (
        <Sheet title={title} onDismiss={dismiss}>
          {description && <div className={styles.description}>{description}</div>}
          <MenuList aria-label={title} items={items} onDone={dismiss} />
        </Sheet>
      )}
    </>
  );
}

/** The search input keeps its text-editing keys; arrows move among rows, Tab reaches their actions. */
export function navigateRows(event: KeyboardEvent<HTMLElement>) {
  const target = event.target as HTMLElement;
  if (
    event.nativeEvent.isComposing ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    !event.currentTarget.contains(target)
  )
    return;
  if (target instanceof HTMLInputElement) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  } else if (!target.hasAttribute("data-workspace-row")) return;
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-workspace-row]:not(:disabled)")];
  const index = listNavigate(event.key, { items, active: items.indexOf(target) });
  if (index === null) return;
  event.preventDefault();
  items[index]?.focus();
}

function Search({
  label,
  query,
  setQuery,
  children,
}: {
  label: string;
  query: string;
  setQuery: (query: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className={styles.find}>
      <SearchField className={styles.search} placeholder={label} aria-label={label} value={query} onChange={setQuery} />
      {children}
    </div>
  );
}

interface RowProps {
  workspace: Workspace;
  routeLabel?: string;
  showPath?: boolean;
  onOpen: () => void;
  onClose?: () => void;
  onCloseProject?: () => void;
  alternates?: readonly Workspace[];
  onOpenAlternate?: (alt: Workspace) => void;
  disabled?: boolean;
  onPin?: () => void;
  onRemove?: () => void;
  onAllow?: () => void;
  selected?: boolean;
  marker?: string;
  detail?: string;
}

/** A local path on a computer is still remote to the phone. Never fetch its icon from a different peer. */
export function badgeLocation(w: Workspace) {
  return parseRemoteLocation(w.path)
    ? w.path
    : remoteLocation(
        w.transport === "ssh" ? { kind: "ssh", config: w.hostId } : { kind: "iroh", host: w.hostId },
        w.path,
      );
}

/** First-hop transport when a workspace is bridged through a paired computer (`via`, always P2P/iroh). */
export function badgeVia(w: Workspace): RemoteTarget["kind"] | undefined {
  return w.via && parseRemoteLocation(w.path) ? "iroh" : undefined;
}

function ProjectButton({
  workspace: w,
  onOpen,
  disabled,
  selected,
  detail,
  location = locationOf(w),
  routeLabel = workspaceLabel(w),
  routeTag,
  mode = "home",
  showPath = false,
  marker,
  id,
}: RowProps & {
  location?: string;
  routeTag?: string;
  mode?: "home" | "host";
  id?: string;
}) {
  const t = useTx();
  const kind = transportOf(w);
  const viaTransport = badgeVia(w);
  const path = `${location}:${w.displayPath}`;
  const status = w.missing ? t("Unavailable") : detail;
  const branch = mode === "host" && w.via ? null : w.branch;
  const action = t`Open ${w.name} on ${location}`;
  return (
    <button
      id={id}
      type="button"
      className={clsx(styles.open, mode === "host" && styles.nested)}
      data-workspace-row=""
      aria-current={selected ? true : undefined}
      aria-label={[action, w.displayPath, transportName(kind), w.branch, status, marker].filter(Boolean).join(" · ")}
      title={path}
      disabled={disabled || w.missing}
      onClick={onOpen}
    >
      <ProjectBadge name={w.name} path={badgeLocation(w)} viaTransport={viaTransport} className={styles.avatar} />
      <span className={styles.text}>
        <span className={styles.line}>
          <span className={styles.projectTitle}>
            <span className={styles.projectName} title={w.name}>
              {w.name}
            </span>
            {w.pinned && <Icon name="pin" size={12} className={styles.pinIcon} />}
          </span>
          {mode === "host" && routeTag && (
            <span className={styles.routeTag} title={routeTag}>
              {viaTransport && (
                <span className={styles.hopIcon} data-remote-hop="" aria-hidden="true">
                  <Icon name="remote-hop" size={12} />
                </span>
              )}
              <span className={styles.ellipsis}>{routeTag}</span>
            </span>
          )}
        </span>
        {mode !== "host" && (
          <span className={styles.location} title={routeLabel}>
            {viaTransport && (
              <span className={styles.hopIcon} data-remote-hop="" aria-hidden="true">
                <Icon name="remote-hop" size={12} />
              </span>
            )}
            <span className={styles.ellipsis}>{routeLabel}</span>
          </span>
        )}
        {(branch || status || showPath) && (
          <span className={clsx(styles.meta, styles.projectMeta)}>
            {branch && (
              <span className={styles.branch}>
                <Icon name="branch" size={14} />
                <span className={styles.ellipsis} title={branch}>
                  {branch}
                </span>
              </span>
            )}
            {status && <span className={styles.state}>{status}</span>}
            {showPath && (
              <span className={styles.path}>
                <bdi dir="ltr">{w.displayPath}</bdi>
              </span>
            )}
          </span>
        )}
      </span>
      {marker && (
        <span className={styles.marker}>
          {selected && <Icon name="check" size={15} />}
          {marker}
        </span>
      )}
    </button>
  );
}

export function ProjectRow(
  props: RowProps & {
    location?: string;
    nested?: boolean;
    direct?: boolean;
    swipeClose?: { revealed: boolean; onReveal: (key?: string) => void; onClose: () => void };
  },
) {
  const {
    workspace: w,
    selected,
    disabled,
    nested,
    direct,
    location = locationOf(w),
    onClose,
    onCloseProject,
    alternates = [],
    onOpenAlternate,
    onPin,
    onRemove,
    onAllow,
    swipeClose,
  } = props;
  const t = useTx();
  const id = useId();
  const routeTag = nested
    ? w.via
      ? (props.routeLabel ?? workspaceLabel(w))
      : direct
        ? t("Direct")
        : t("Local")
    : undefined;
  const slider = useRef<HTMLDivElement>(null);
  const revealed = !!swipeClose?.revealed;
  const onReveal = swipeClose?.onReveal;

  useEffect(() => {
    const row = slider.current;
    if (!revealed || !row || !onReveal) return;
    const dismiss = () => onReveal();
    const outside = (event: Event) => {
      if (event.target instanceof Node && !row.contains(event.target)) dismiss();
    };
    const layer = openLayer(() => row, dismiss, dismiss);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      layer.release();
      row.scrollLeft = 0;
    };
  }, [revealed, onReveal]);

  const items: MenuItem[] = [];
  if (onPin) items.push({ label: w.pinned ? "Unpin" : "Pin", icon: "pin", run: onPin });
  if (onOpenAlternate) {
    for (const alt of alternates) {
      if (alt.via) {
        items.push({ label: t`Route via ${alt.via}`, icon: "remote-hop", run: () => onOpenAlternate(alt) });
      } else {
        items.push({
          label: t`Open directly on ${alt.hostName}`,
          icon: alt.transport === "iroh" ? "p2p" : "remote",
          run: () => onOpenAlternate(alt),
        });
      }
    }
  }
  if (onAllow && directCandidate(w) && !alternates.some((a) => !a.via)) {
    items.push({ label: t`Connect without ${w.via}`, icon: "p2p", run: onAllow });
  }
  if (onCloseProject) {
    items.push({ label: "Close Project…", icon: "close", danger: true, run: onCloseProject });
  }
  if (onRemove && (!onCloseProject || w.missing)) {
    items.push({ label: "Remove from Recent Projects", icon: "close", danger: true, run: onRemove });
  }

  const row = (
    <div className={clsx(styles.row, selected && styles.selected)}>
      <ProjectButton
        {...props}
        id={id}
        routeTag={routeTag}
        mode={nested ? "host" : "home"}
        onOpen={() => (revealed && onReveal ? onReveal() : props.onOpen())}
      />
      {(onClose || items.length > 0) && (
        <div className={styles.rowActions}>
          {onClose && (
            <IconButton
              icon="close"
              title="Close Project"
              aria-describedby={id}
              disabled={disabled}
              onClick={onClose}
            />
          )}
          {items.length > 0 && (
            <WorkspaceActions
              title={t`Actions for ${w.name} on ${location}`}
              icon="more"
              disabled={disabled}
              description={`${location}:${w.displayPath}`}
              items={items}
            />
          )}
        </div>
      )}
    </div>
  );

  if (!swipeClose) return row;

  return (
    <div
      ref={slider}
      className={styles.group}
      data-revealed={revealed || undefined}
      onScroll={(e) => {
        const open = e.currentTarget.scrollLeft > 0;
        if (open !== revealed) swipeClose.onReveal(open ? w.key : undefined);
      }}
    >
      {row}
      <button
        type="button"
        className={styles.deleteConnection}
        aria-label={t`Close ${w.name}`}
        aria-haspopup="dialog"
        aria-hidden={!revealed}
        disabled={!revealed}
        onClick={() => {
          swipeClose.onReveal();
          swipeClose.onClose();
        }}
      >
        <T>Close</T>
      </button>
    </div>
  );
}

function Back({ onDismiss }: { onDismiss: () => void }) {
  useSheetNav(useMemo(() => ({ back: onDismiss, backLabel: "Back" }), [onDismiss]));
  return null;
}

function HostDetails({
  host,
  projects,
  label,
  onDismiss,
  online,
  actions,
}: {
  host: PhoneHost;
  projects: readonly Workspace[];
  label: string;
  onDismiss: () => void;
  online: boolean;
  actions: HomeProps;
}) {
  const t = useTx();
  const [name, setName] = useState(host.name);
  const names = projectLabels(projects);
  const remotes = [...names.routes.values()].filter((w) => w.via);
  const connected = host.connected && online;
  const status = connection(host, online, true);
  const run = (action: () => void) => {
    onDismiss();
    action();
  };
  return (
    <Dialog
      open
      className={styles.details}
      title={
        <span className={styles.detailTitle}>
          <span className={styles.ellipsis} title={label}>
            {label}
          </span>
          <small>
            {host.host ? t("Server") : t("Desktop")} · {status}
          </small>
        </span>
      }
      aria-label={t`Host details for ${label}`}
      onClose={onDismiss}
    >
      <Back onDismiss={onDismiss} />
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && name.trim() !== host.name) run(() => actions.onRename(host, name.trim()));
        }}
      >
        <label className={styles.field}>
          <T>Display name on this phone</T>
          <Input value={name} onChange={(e) => setName(e.target.value)} autoSelect />
        </label>
        <div className={styles.part}>
          <h2>{connected ? t("Current connection") : t("Saved connection")}</h2>
          <div className={styles.hop}>
            <Icon name="mobile" size={18} />
            <T>This phone</T>
          </div>
          <div className={styles.hop}>
            <Icon name={host.transport === "iroh" ? "p2p" : "remote"} size={18} />
            <span>{label}</span>
            <Transport kind={host.transport} />
            <small>{status}</small>
          </div>
          {remotes.map((w) => (
            <div key={w.key} className={clsx(styles.hop, styles.second)}>
              <Icon name="remote" size={18} />
              <span>{names.route(w).name}</span>
              <Transport kind={transportOf(w)} />
              <small>{w.displayPath}</small>
            </div>
          ))}
          {remotes.length > 0 && (
            <p>
              {connected && host.rttMs !== undefined && <>{t`Latency is measured from this phone to ${label}.`} </>}
              {t`${label} must stay online.`}
            </p>
          )}
        </div>
        <div>
          {remotes.filter(directCandidate).map((w) => (
            <button key={w.key} type="button" className={styles.command} onClick={() => run(() => actions.onAllow(w))}>
              <Icon name="p2p" size={20} />
              <span className={styles.text}>
                {t`Connect without ${label}`}
                <small>{t`Authorize this phone for P2P on ${names.route(w).name}.`}</small>
              </span>
              <Icon name="chevron-right" size={15} />
            </button>
          ))}
          <button type="button" className={styles.command} onClick={() => run(actions.onAdd)}>
            <Icon name="plus" size={20} />
            <T>Add Connection</T>
            <Icon name="chevron-right" size={15} />
          </button>
        </div>
        <div className={styles.part}>
          <button type="button" className={styles.command} onClick={() => run(() => actions.onConnect(host))}>
            <Icon name="folder" size={18} />
            <T>Projects</T>
            <small>{t`${projects.length} saved`}</small>
            <Icon name="chevron-right" size={15} />
          </button>
          <button type="button" className={styles.command} onClick={() => run(() => actions.onFolder(host))}>
            <Icon name="folder-open" size={18} />
            <T>Open Folder</T>
            <Icon name="chevron-right" size={15} />
          </button>
        </div>
        <div className={styles.buttons}>
          <Button variant="ghost" className={styles.forget} onClick={() => actions.onForget(host)}>
            Delete Connection…
          </Button>
          <Button type="submit" variant="primary" disabled={!name.trim() || name.trim() === host.name}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function sameWorkspaceRoute(a: Workspace, b: Workspace) {
  return a.hostId === b.hostId && a.path === b.path;
}

function matchesWorkspace(group: WorkspaceGroup, target?: Workspace | null) {
  if (!target) return false;
  return (
    group.primary.key === target.key ||
    sameWorkspaceRoute(group.primary, target) ||
    group.alternates.some((alt) => sameWorkspaceRoute(alt, target))
  );
}

function HostStrip({
  host,
  label,
  showName,
  online,
  onSync,
  onFolder,
  onDetails,
}: {
  host: PhoneHost;
  label: string;
  showName: boolean;
  online: boolean;
  onSync: () => void;
  onFolder: () => void;
  onDetails: () => void;
}) {
  const t = useTx();
  const status = connection(host, online, true);
  const tone = !online || !host.connected ? "neutral" : host.relayed ? "warning" : "success";
  return (
    <div className={styles.hostStrip} data-host-strip="">
      <div className={styles.hostStripInfo}>
        {showName && (
          <span className={styles.hostStripName} title={label}>
            <bdi>{label}</bdi>
          </span>
        )}
        <span className={styles.meta}>
          <span aria-hidden="true">
            <Badge dot tone={tone}>
              {status}
            </Badge>
          </span>
          <span className={styles.ellipsis}>{[transportName(host.transport), status].join(" · ")}</span>
        </span>
      </div>
      <div className={styles.hostStripActions}>
        {host.connected ? (
          <IconButton
            className={styles.stripIcon}
            icon="refresh"
            iconSize={18}
            disabled={!online}
            title={t`Refresh ${label}`}
            onClick={onSync}
          />
        ) : (
          <Button
            variant="ghost"
            className={styles.stripAction}
            disabled={!online}
            aria-label={t`Connect to ${label}`}
            onClick={onSync}
          >
            Connect
          </Button>
        )}
        <IconButton
          className={styles.stripIcon}
          icon="folder-open"
          iconSize={18}
          disabled={!online}
          title={t`Open folder on ${label}`}
          onClick={onFolder}
        />
        <IconButton
          className={styles.stripIcon}
          icon="more"
          iconSize={18}
          title={t`Host details for ${label}`}
          aria-haspopup="dialog"
          onClick={onDetails}
        />
      </div>
    </div>
  );
}

function ProjectsView(props: HomeProps & { groups: readonly WorkspaceGroup[] }) {
  const {
    hosts,
    workspaces,
    groups,
    current,
    previous,
    initialHostId,
    onBack,
    onOpen,
    onCloseProject,
    onPin,
    onRemove,
    onAllow,
    onConnect,
    onSyncHost,
    onFolder,
  } = props;
  const t = useTx();
  const online = useOnline();
  const [query, setQuery] = useState("");
  const [hostFilter, setHostFilter] = useState<string | undefined>(initialHostId);
  const [revealed, setRevealed] = useState<string>();
  const [detailsHostId, setDetailsHostId] = useState<string>();
  const chipPress = useRef<{ timer: number; x: number; y: number; fired: boolean; cleanup: () => void } | null>(null);
  const suppressChipClick = useRef(false);

  const clearChipPress = () => {
    if (chipPress.current) {
      window.clearTimeout(chipPress.current.timer);
      chipPress.current.cleanup();
      chipPress.current = null;
    }
  };
  useEffect(() => () => clearChipPress(), []);

  const allGroups = useMemo(() => {
    if (!current || groups.some((g) => matchesWorkspace(g, current))) return groups;
    return [{ primary: { ...current, open: true }, alternates: [], openTarget: current }, ...groups];
  }, [groups, current]);

  const activeFilter = hostFilter && hosts.some((h) => h.id === hostFilter) ? hostFilter : undefined;
  const hostMap = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const focusedHost = activeFilter ? hostMap.get(activeFilter) : hosts.length === 1 ? hosts[0] : undefined;
  const detailsHost = detailsHostId ? hostMap.get(detailsHostId) : undefined;
  const labels = useMemo(
    () =>
      hostLabels(
        hosts.length
          ? hosts
          : allGroups.map((g) => ({ id: g.primary.hostId, name: g.primary.via ?? g.primary.hostName })),
      ),
    [hosts, allGroups],
  );
  const names = useMemo(
    () =>
      projectLabels(
        allGroups.map((g) => g.primary),
        labels,
      ),
    [allGroups, labels],
  );

  const visible = useMemo(
    () =>
      allGroups.filter((g) => (!activeFilter || g.primary.hostId === activeFilter) && names.matches(g.primary, query)),
    [allGroups, activeFilter, names, query],
  );

  const openGroups = useMemo(() => {
    const open = visible.filter((g) => matchesWorkspace(g, current) || g.primary.open);
    return open.sort((a, b) => {
      const rank = (g: WorkspaceGroup) => (matchesWorkspace(g, current) ? 2 : matchesWorkspace(g, previous) ? 1 : 0);
      return rank(b) - rank(a);
    });
  }, [visible, current, previous]);

  const openSet = useMemo(() => new Set(openGroups), [openGroups]);
  const pinnedGroups = useMemo(() => visible.filter((g) => !openSet.has(g) && g.primary.pinned), [visible, openSet]);
  const recentGroups = useMemo(() => visible.filter((g) => !openSet.has(g) && !g.primary.pinned), [visible, openSet]);
  const sync = onSyncHost ?? onConnect;

  const renderGroup = (g: WorkspaceGroup, isOpenSection: boolean) => {
    const w = g.primary;
    const isCur = matchesWorkspace(g, current);
    const isPrev = !isCur && matchesWorkspace(g, previous);
    const host = hostMap.get(w.hostId);
    const openHost = g.openTarget ? hostMap.get(g.openTarget.hostId) : undefined;
    const canClose =
      isOpenSection && !!onCloseProject && !!g.openTarget && !w.missing && online && (isCur || !!openHost?.connected);
    const allowDirect = online && (!host || isPairedDesktop(host));
    const detail = !online ? t("Offline") : !isCur && !w.open && host && !host.connected ? saved(w.synced) : undefined;
    return (
      <ProjectRow
        key={w.key}
        workspace={w}
        {...names.row(w)}
        selected={isCur}
        marker={isCur ? t("Current") : isPrev ? t("Previous Project") : undefined}
        detail={detail}
        alternates={g.alternates}
        onOpenAlternate={onOpen}
        onOpen={() => (isCur && onBack ? onBack() : onOpen(w))}
        onPin={() => onPin(w, g.alternates)}
        onRemove={() => onRemove(w, g.alternates)}
        onAllow={allowDirect ? () => onAllow(w) : undefined}
        onCloseProject={canClose ? () => onCloseProject(g.openTarget!) : undefined}
        swipeClose={
          canClose
            ? {
                revealed: revealed === w.key,
                onReveal: setRevealed,
                onClose: () => onCloseProject(g.openTarget!),
              }
            : undefined
        }
      />
    );
  };

  const focusedLabel = focusedHost ? (labels.get(focusedHost.id) ?? focusedHost.name) : "";

  return (
    <div className={styles.page} onKeyDown={navigateRows}>
      <Search label="Search projects or hosts" query={query} setQuery={setQuery} />
      {hosts.length > 1 && (
        <div className={styles.hostChips} role="group" aria-label={t("Filter hosts")}>
          <button
            type="button"
            className={clsx(styles.chip, !activeFilter && styles.chipActive)}
            aria-pressed={!activeFilter}
            onClick={() => {
              setHostFilter(undefined);
              setRevealed(undefined);
            }}
          >
            <T>All</T>
          </button>
          {hosts.map((h) => {
            const label = labels.get(h.id)!;
            const active = activeFilter === h.id;
            const tone = !online || !h.connected ? "neutral" : h.relayed ? "warning" : "success";
            return (
              <button
                key={h.id}
                type="button"
                className={clsx(styles.chip, active && styles.chipActive)}
                aria-pressed={active}
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse" && e.button !== 0) return;
                  clearChipPress();
                  const onEnd = () => {
                    const fired = chipPress.current?.fired;
                    clearChipPress();
                    if (fired) suppressChipClick.current = true;
                  };
                  const cleanup = () => {
                    window.removeEventListener("pointerup", onEnd, true);
                    window.removeEventListener("pointercancel", onEnd, true);
                  };
                  window.addEventListener("pointerup", onEnd, true);
                  window.addEventListener("pointercancel", onEnd, true);
                  const press = {
                    x: e.clientX,
                    y: e.clientY,
                    fired: false,
                    cleanup,
                    timer: window.setTimeout(() => {
                      press.fired = true;
                      setDetailsHostId(h.id);
                    }, 450),
                  };
                  chipPress.current = press;
                }}
                onPointerMove={(e) => {
                  const lp = chipPress.current;
                  if (lp && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 8) clearChipPress();
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  clearChipPress();
                  setDetailsHostId(h.id);
                }}
                onClick={() => {
                  clearChipPress();
                  if (suppressChipClick.current) {
                    suppressChipClick.current = false;
                    return;
                  }
                  setHostFilter(active ? undefined : h.id);
                  setRevealed(undefined);
                }}
              >
                <span className={styles.chipDot} data-tone={tone} aria-hidden="true" />
                <span className={styles.ellipsis}>{label}</span>
              </button>
            );
          })}
        </div>
      )}
      {focusedHost && (
        <HostStrip
          host={focusedHost}
          label={focusedLabel}
          showName={hosts.length === 1}
          online={online}
          onSync={() => sync(focusedHost)}
          onFolder={() => onFolder(focusedHost)}
          onDetails={() => setDetailsHostId(focusedHost.id)}
        />
      )}
      <div className={styles.list} onScroll={() => setRevealed(undefined)}>
        {openGroups.length > 0 && (
          <section className={styles.projectSection}>
            <h2 className={styles.section}>
              <T>Open Projects</T>
              <span>{openGroups.length}</span>
            </h2>
            {openGroups.map((g) => renderGroup(g, true))}
          </section>
        )}
        {pinnedGroups.length > 0 && (
          <section className={styles.projectSection}>
            <h2 className={styles.section}>
              <Icon name="pin" size={13} />
              <T>Pinned</T>
              <span>{pinnedGroups.length}</span>
            </h2>
            {pinnedGroups.map((g) => renderGroup(g, false))}
          </section>
        )}
        {recentGroups.length > 0 && (
          <section className={styles.projectSection}>
            <h2 className={styles.section}>
              <T>Recent Projects</T>
              <span>{recentGroups.length}</span>
            </h2>
            {recentGroups.map((g) => renderGroup(g, false))}
          </section>
        )}
        {!visible.length && (
          <EmptyState
            title={
              query
                ? "No matching projects"
                : focusedHost
                  ? t`No recent projects on ${focusedLabel}`
                  : "No recent projects"
            }
            actions={
              !query &&
              focusedHost &&
              online &&
              (focusedHost.connected ? (
                <Button variant="primary" icon="folder-open" onClick={() => onFolder(focusedHost)}>
                  Open Folder
                </Button>
              ) : (
                <Button variant="primary" onClick={() => sync(focusedHost)}>
                  Connect
                </Button>
              ))
            }
          />
        )}
      </div>
      {detailsHost && (
        <HostDetails
          host={detailsHost}
          label={labels.get(detailsHost.id) ?? detailsHost.name}
          projects={workspaces.filter((w) => w.hostId === detailsHost.id)}
          online={online}
          actions={props}
          onDismiss={() => setDetailsHostId(undefined)}
        />
      )}
    </div>
  );
}

function HostRow({
  host,
  labels,
  projects,
  lastUsed,
  online,
  revealed,
  onReveal,
  actions,
}: {
  host: PhoneHost;
  labels: ReadonlyMap<string, string>;
  projects: readonly Workspace[];
  lastUsed: boolean;
  online: boolean;
  revealed: boolean;
  onReveal: (id?: string) => void;
  actions: HomeProps;
}) {
  const t = useTx();
  const [details, setDetails] = useState(false);
  const slider = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = labels.get(host.id)!;
  const status = connection(host, online, true);
  const tone = !online || !host.connected ? "neutral" : host.relayed ? "warning" : "success";

  useEffect(() => {
    const row = slider.current;
    if (!revealed || !row) return;
    const dismiss = () => onReveal();
    const outside = (event: Event) => {
      if (event.target instanceof Node && !row.contains(event.target)) dismiss();
    };
    const layer = openLayer(() => row, dismiss, dismiss);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      layer.release();
      row.scrollLeft = 0;
    };
  }, [revealed, onReveal]);

  const hostAction = host.connected && online ? t`Projects on ${label}` : t`Connect to ${label}`;
  return (
    <div className={styles.hostRow}>
      <div
        ref={slider}
        className={styles.group}
        data-revealed={revealed || undefined}
        onScroll={(e) => {
          const open = e.currentTarget.scrollLeft > 0;
          if (open !== revealed) onReveal(open ? host.id : undefined);
        }}
      >
        <div className={styles.row}>
          <button
            ref={trigger}
            type="button"
            className={styles.host}
            data-workspace-row=""
            aria-label={hostAction}
            onClick={() => (revealed ? onReveal() : actions.onConnect(host))}
          >
            <span className={styles.text}>
              <span className={styles.line}>
                <span className={clsx(styles.ellipsis, label !== host.name && styles.suffixed)} title={label}>
                  <bdi>{label}</bdi>
                </span>
              </span>
              <span className={styles.meta}>
                <span aria-hidden="true">
                  <Badge dot tone={tone}>
                    {status}
                  </Badge>
                </span>
                <span className={styles.ellipsis}>
                  {[transportName(host.transport), status, lastUsed && t("Last used")].filter(Boolean).join(" · ")}
                </span>
              </span>
            </span>
            {projects.length > 0 && (
              <span className={styles.count} aria-hidden="true">
                {projects.length}
              </span>
            )}
            <Icon name="chevron-right" size={16} className={styles.disclosure} />
          </button>
          <IconButton
            className={styles.moreButton}
            icon="more"
            iconSize={18}
            title={t`Host details for ${label}`}
            aria-haspopup="dialog"
            onClick={() => setDetails(true)}
          />
        </div>
        <button
          type="button"
          className={styles.deleteConnection}
          aria-label={t`Delete connection to ${label}`}
          aria-haspopup="dialog"
          aria-hidden={!revealed}
          disabled={!revealed}
          onClick={() => {
            trigger.current?.focus({ preventScroll: true });
            actions.onForget(host);
          }}
        >
          <T>Delete</T>
        </button>
      </div>
      {details && (
        <HostDetails
          host={host}
          label={label}
          projects={projects}
          online={online}
          actions={actions}
          onDismiss={() => setDetails(false)}
        />
      )}
    </div>
  );
}

function Hosts(actions: HomeProps) {
  const { hosts, workspaces } = actions;
  const t = useTx();
  const [query, setQuery] = useState("");
  const [servers, setServers] = useState<boolean>();
  const [revealed, setRevealed] = useState<string>();
  const online = useOnline();
  const labels = hostLabels(hosts);
  const projectNames = useMemo(() => projectLabels(workspaces, labels), [workspaces, labels]);
  const groups = [
    { server: false, label: t("Paired Computers") },
    { server: true, label: t("Direct Connections") },
  ];
  const hasDesktops = hosts.some((h) => !h.host);
  const hasServers = hosts.some((h) => h.host);
  const showSearch = hosts.length > 2 || query.length > 0;
  const showFilter = showSearch && hasDesktops && hasServers;
  const trimmed = query.trim().toLowerCase();
  const searching = trimmed.length > 0;
  const visible = hosts.flatMap((h) => {
    if (showFilter && servers !== undefined && h.host !== servers) return [];
    const allProjects = workspaces.filter((w) => w.hostId === h.id);
    const hostMatches = !searching || labels.get(h.id)!.toLowerCase().includes(trimmed);
    const hasMatchingProject = searching && allProjects.some((w) => projectNames.matches(w, query));
    if (!hostMatches && !hasMatchingProject) return [];
    return [{ host: h, projects: allProjects }];
  });
  return (
    <div className={styles.page} onKeyDown={navigateRows}>
      {showSearch && (
        <Search label="Search projects or hosts" query={query} setQuery={setQuery}>
          {showFilter && (
            <WorkspaceActions
              title={t("Filter hosts")}
              icon="filter"
              pressed={servers !== undefined}
              items={[{ server: undefined, label: t("All Hosts") }, ...groups].map(({ server, label }) => ({
                label,
                checked: servers === server,
                run: () => setServers(server),
              }))}
            />
          )}
        </Search>
      )}
      <div className={styles.list} onScroll={() => setRevealed(undefined)}>
        {groups.map(({ server, label }) => {
          const group = visible.filter((item) => item.host.host === server);
          return (
            group.length > 0 && (
              <section key={label} className={styles.hostSection}>
                <h2 className={styles.section}>{label}</h2>
                {group.map(({ host, projects }) => (
                  <HostRow
                    key={host.id}
                    labels={labels}
                    host={host}
                    projects={projects}
                    lastUsed={!workspaces.length && host === hosts.find((h) => !h.host)}
                    online={online}
                    revealed={revealed === host.id}
                    onReveal={setRevealed}
                    actions={actions}
                  />
                ))}
              </section>
            )
          );
        })}
        {!visible.length && <EmptyState title="No matching connections" />}
      </div>
    </div>
  );
}

export function WorkspaceHome(props: HomeProps) {
  const { hosts, workspaces, workspaceGroups, current, onBack, onAdd } = props;
  const groups = useMemo(
    () => workspaceGroups ?? canonicalizeWorkspaces(workspaces, hosts, current),
    [workspaceGroups, workspaces, hosts, current],
  );
  const hasProjects = groups.length > 0 || !!current;

  return (
    <div className={styles.home}>
      <header className={clsx(mobile.appBar, styles.brand, onBack && styles.brandWithBack)}>
        {onBack && <IconButton icon="chevron-left" iconSize={22} title="Back" data-back="" onClick={onBack} />}
        <h1 className={clsx(gate.wordmark, onBack && styles.brandCentered)}>
          <Icon name="openidea-mark" size={22} />
          <T>Workspaces</T>
        </h1>
        <IconButton className={styles.addButton} icon="plus" iconSize={20} title="Add Connection" onClick={onAdd} />
      </header>
      <main className={clsx(mobile.pages, styles.island)}>
        {hasProjects ? <ProjectsView {...props} groups={groups} /> : <Hosts {...props} />}
      </main>
    </div>
  );
}
