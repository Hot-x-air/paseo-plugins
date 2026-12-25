import type {
  AttentionItem,
  GasCityConvoy,
  GasCityEvent,
  GasCitySession,
  GasCityWorkItem,
  SupervisorDiscovery,
} from "../shared";

export type DashboardRow =
  | { kind: "status"; tone: "loading" | "error" | "refreshing" | "stale"; message: string }
  | { kind: "empty"; message: string }
  | { kind: "attention"; item: AttentionItem }
  | { kind: "session"; item: GasCitySession }
  | { kind: "convoy"; item: GasCityConvoy }
  | { kind: "fold"; hidden: number; showing: boolean }
  | { kind: "work"; item: GasCityWorkItem }
  | { kind: "event"; item: GasCityEvent };

export interface DashboardSection {
  id: "attention" | "sessions" | "convoys" | "work" | "events";
  title: string;
  data: DashboardRow[];
  truncated: boolean;
}

export interface DashboardData {
  attention:
    | { scope: "city" | "city-and-rig"; items: readonly AttentionItem[]; truncated: boolean }
    | undefined;
  sessions:
    | { scope: "city" | "rig"; items: readonly GasCitySession[]; truncated: boolean }
    | undefined;
  convoys:
    | {
        scope: "city" | "rig-and-unattributed";
        items: readonly GasCityConvoy[];
        hiddenPlumbing: number;
        truncated: boolean;
      }
    | undefined;
  /** The operator asked to see auto-created input and sling convoys. */
  showPlumbing?: boolean;
  work:
    | { scope: "city" | "rig"; items: readonly GasCityWorkItem[]; truncated: boolean }
    | undefined;
  events:
    | { scope: "supervisor-head" | "city"; items: readonly GasCityEvent[]; truncated: boolean }
    | undefined;
}

const severityOrder = { critical: 0, warning: 1, info: 2 } as const;

function timestamp(value: string | null): number {
  if (value === null) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function withEmptyRow<T>(items: readonly T[], message: string, wrap: (item: T) => DashboardRow) {
  return items.length > 0 ? items.map(wrap) : [{ kind: "empty", message } satisfies DashboardRow];
}

const STUCK_STATE = /stuck|error|fail|quarantin|blocked|waiting|pending|crash/i;

/** Lower ranks first: needs input, stuck, running, then the rest. */
function sessionRank(session: GasCitySession): number {
  if (session.needsInput) return 0;
  // start-pending is a normal start, not a session that waits for someone.
  if (session.state !== "start-pending" && STUCK_STATE.test(session.state)) return 1;
  if (session.running) return 2;
  return 3;
}

function workRank(item: GasCityWorkItem): number {
  if (item.status === "in_progress") return 0;
  if (item.status === "closed") return 2;
  return 1;
}

export function buildDashboardSections(data: DashboardData): DashboardSection[] {
  const attention = [...(data.attention?.items ?? [])].sort((left, right) => {
    const bySeverity = severityOrder[left.severity] - severityOrder[right.severity];
    if (bySeverity !== 0) return bySeverity;
    return timestamp(right.observedAt) - timestamp(left.observedAt);
  });
  const sessions = [...(data.sessions?.items ?? [])].sort((left, right) => {
    const byRank = sessionRank(left) - sessionRank(right);
    if (byRank !== 0) return byRank;
    return (
      timestamp(right.lastActiveAt ?? right.createdAt) -
      timestamp(left.lastActiveAt ?? left.createdAt)
    );
  });
  const convoys = [...(data.convoys?.items ?? [])].sort((left, right) => {
    if (left.blocked !== right.blocked) return left.blocked ? -1 : 1;
    const leftPriority = left.priority ?? Number.MAX_SAFE_INTEGER;
    const rightPriority = right.priority ?? Number.MAX_SAFE_INTEGER;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    return (
      timestamp(right.updatedAt ?? right.createdAt) - timestamp(left.updatedAt ?? left.createdAt)
    );
  });
  const events = [...(data.events?.items ?? [])].sort(
    (left, right) => right.sequence - left.sequence,
  );
  const work = [...(data.work?.items ?? [])].sort((left, right) => {
    const byRank = workRank(left) - workRank(right);
    if (byRank !== 0) return byRank;
    const leftPriority = left.priority ?? Number.MAX_SAFE_INTEGER;
    const rightPriority = right.priority ?? Number.MAX_SAFE_INTEGER;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    return (
      timestamp(right.updatedAt ?? right.createdAt) - timestamp(left.updatedAt ?? left.createdAt)
    );
  });

  return [
    {
      id: "attention",
      title:
        data.attention?.scope === "city-and-rig"
          ? "Attention · city + rig"
          : "Attention · city-wide",
      data: withEmptyRow(attention, "No resources need attention.", (item) => ({
        kind: "attention",
        item,
      })),
      truncated: data.attention?.truncated ?? false,
    },
    {
      id: "sessions",
      title: data.sessions?.scope === "rig" ? "Sessions · mapped rig" : "Sessions · city-wide",
      data: withEmptyRow(sessions, "No sessions in this scope.", (item) => ({
        kind: "session",
        item,
      })),
      truncated: data.sessions?.truncated ?? false,
    },
    {
      id: "work",
      title: data.work?.scope === "rig" ? "Work · mapped rig" : "Work · city-wide",
      data: withEmptyRow(work, "No work in this scope.", (item) => ({ kind: "work", item })),
      truncated: data.work?.truncated ?? false,
    },
    {
      id: "convoys",
      title:
        data.convoys?.scope === "rig-and-unattributed"
          ? "Convoys · mapped rig + unattributed"
          : "Convoys · city-wide",
      data: convoyRows(convoys, data.convoys?.hiddenPlumbing ?? 0, data.showPlumbing ?? false),
      truncated: data.convoys?.truncated ?? false,
    },
    {
      id: "events",
      title:
        data.events?.scope === "supervisor-head"
          ? "Supervisor events · head snapshot"
          : "Recent events · city-wide",
      data: withEmptyRow(events, "No recent events.", (item) => ({ kind: "event", item })),
      truncated: data.events?.truncated ?? false,
    },
  ];
}

function convoyRows(
  convoys: readonly GasCityConvoy[],
  hidden: number,
  showing: boolean,
): DashboardRow[] {
  const plumbing = convoys.filter((convoy) => convoy.plumbing).length;
  const fold: DashboardRow[] =
    hidden > 0 || (showing && plumbing > 0)
      ? [{ kind: "fold", hidden: showing ? plumbing : hidden, showing }]
      : [];
  const rows = convoys.map((item) => ({ kind: "convoy", item }) satisfies DashboardRow);
  if (rows.length === 0 && fold.length === 0) {
    return [{ kind: "empty", message: "No convoys in this scope." }];
  }
  return [...fold, ...rows];
}

export function foldLabel(row: { hidden: number; showing: boolean }): string {
  const noun = row.hidden === 1 ? "auto-created convoy" : "auto-created convoys";
  return row.showing
    ? `Showing ${row.hidden} ${noun} · Hide`
    : `${row.hidden} ${noun} hidden · Show all`;
}

export type RefreshPresentation =
  | { state: "loading"; label: string }
  | { state: "error"; label: string }
  | { state: "refreshing"; label: string }
  | { state: "stale"; label: string }
  | { state: "ready"; label: string };

export function presentSection(
  section: DashboardSection,
  query: { hasData: boolean; isPending: boolean; isFetching: boolean; error: unknown },
): DashboardSection {
  const reason = query.error instanceof Error ? ` ${query.error.message}` : "";
  if (!query.hasData && query.isPending) {
    return {
      ...section,
      data: [
        { kind: "status", tone: "loading", message: `Loading ${section.title.toLowerCase()}…` },
      ],
    };
  }
  if (!query.hasData && query.error) {
    return {
      ...section,
      data: [
        {
          kind: "status",
          tone: "error",
          message: `Could not load ${section.title.toLowerCase()}.${reason}`,
        },
      ],
    };
  }
  if (query.hasData && query.error) {
    return {
      ...section,
      data: [
        {
          kind: "status",
          tone: "stale",
          message: `Refresh failed. Showing stale data.${reason}`,
        },
        ...section.data,
      ],
    };
  }
  if (query.hasData && query.isFetching) {
    return {
      ...section,
      data: [
        { kind: "status", tone: "refreshing", message: "Refreshing stale data…" },
        ...section.data,
      ],
    };
  }
  return section;
}
export function refreshPresentation(input: {
  hasData: boolean;
  isPending: boolean;
  isFetching: boolean;
  error: unknown;
  /** Which part failed, for example "sessions", so the label says whether it matters. */
  failedPart?: string | null;
  refreshedAt?: string | null;
}): RefreshPresentation {
  const detail = [
    input.failedPart,
    input.error instanceof Error ? input.error.message.replace(/\.$/, "") : null,
  ]
    .filter(Boolean)
    .join(": ");
  const what = detail ? ` (${detail})` : "";
  if (!input.hasData && input.isPending) return { state: "loading", label: "Loading live data" };
  if (!input.hasData && input.error) return { state: "error", label: `Load failed${what}` };
  if (input.hasData && input.error)
    return { state: "stale", label: `Refresh failed${what} · showing stale data` };
  if (input.hasData && input.isFetching)
    return { state: "refreshing", label: "Refreshing stale data" };
  if (input.refreshedAt) {
    const parsed = Date.parse(input.refreshedAt);
    if (Number.isFinite(parsed)) {
      return { state: "ready", label: `Updated ${new Date(parsed).toLocaleTimeString()}` };
    }
  }
  return { state: "ready", label: "Live data ready" };
}

export type SessionActionName =
  | "wake"
  | "message"
  | "submit"
  | "stop"
  | "suspend"
  | "close"
  | "kill";

export function sessionActionsFor(
  session: Pick<GasCitySession, "running" | "state" | "submissionKinds">,
): SessionActionName[] {
  if (session.state.toLowerCase() === "closed") return [];
  if (!session.running) return ["wake", "close"];
  const actions: SessionActionName[] = [];
  if (session.submissionKinds.includes("message")) actions.push("message");
  if (session.submissionKinds.includes("submit")) actions.push("submit");
  actions.push("stop", "suspend", "close", "kill");
  return actions;
}

export function selectAvailableCity(
  preferred: string | null,
  cities: readonly { name: string }[],
): string | null {
  if (preferred && cities.some(({ name }) => name === preferred)) return preferred;
  return cities[0]?.name ?? null;
}

export function cityQueryRoot(
  hostId: string,
  endpointUrl: string,
  cityName: string,
  rigName: string | null,
) {
  return ["gas-city", hostId, endpointUrl, cityName, rigName ?? "all-rigs"] as const;
}

export interface SlingArguments {
  beadId: string;
  agent: string;
}

function tokenize(input: string): string[] | null {
  const tokens: string[] = [];
  let token = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (const character of input.trim()) {
    if (escaped) {
      token += character;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else token += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (/\s/.test(character)) {
      if (token) {
        tokens.push(token);
        token = "";
      }
      continue;
    }
    token += character;
  }

  if (escaped) token += "\\";
  if (quote) return null;
  if (token) tokens.push(token);
  return tokens;
}

export function parseSlingArguments(input: string): SlingArguments | null {
  const tokens = tokenize(input);
  if (!tokens || tokens.length > 2) return null;
  return { beadId: tokens[0] ?? "", agent: tokens[1] ?? "" };
}

export function sessionName(session: GasCitySession): string {
  return session.agentName ?? session.title;
}

/** The role, left out when it only repeats the agent's name. */
export function sessionRole(session: GasCitySession): string | null {
  if (session.system) return "system";
  return session.role && session.role !== sessionName(session) ? session.role : null;
}

export function sessionAccessibilityLabel(session: GasCitySession): string {
  return [
    sessionName(session),
    sessionRole(session),
    session.needsInput ? "needs input" : session.running ? "running" : session.state,
    session.activeWorkTitle ? `Working on ${session.activeWorkTitle}` : null,
    session.rigName ? `Rig ${session.rigName}` : null,
    session.provider ? `Provider ${session.provider}` : null,
  ]
    .filter(Boolean)
    .join(". ")
    .concat(".");
}

/** done/total from the convoy's tracked beads, or null when there is nothing to count. */
export function convoyProgress(convoy: GasCityConvoy): string | null {
  if (convoy.closedWork === null || convoy.totalWork === null || convoy.totalWork === 0) {
    return null;
  }
  return `${convoy.closedWork}/${convoy.totalWork} done`;
}

/** Joins the row fields that have a value; empty ones are left out, not filled with placeholders. */
export function metaLine(...parts: ReadonlyArray<string | null | undefined | false>): string {
  return parts.filter((part): part is string => Boolean(part)).join(" · ");
}

export const CITY_SCREEN_ID = "city";

export function cityScreenParams(city: string): Record<string, string> {
  return { city };
}

export function parseCityParam(params: Record<string, string>): string | null {
  const city = params.city?.trim();
  return city ? city : null;
}

export function cityScreenTitle(params: Record<string, string>): string {
  const city = parseCityParam(params);
  return city ? `${city} · Gas City` : "Gas City";
}

export type SupervisorTone = "loading" | "healthy" | "warning" | "unavailable" | "unconfigured";

export interface SupervisorHealth {
  tone: SupervisorTone;
  /** Short text for the sidebar trailing slot. */
  badge: string;
  /** One-line explanation for the popover and accessibility labels. */
  summary: string;
}

/** Health is "healthy" only when the supervisor answered with a usable summary and no diagnostics. */
export function supervisorHealth(input: {
  data: SupervisorDiscovery | undefined;
  error: unknown;
  pending: boolean;
}): SupervisorHealth {
  const { data, error, pending } = input;
  // A failed refresh outranks cached data: never show "healthy" from a stale success.
  if (error || !data) {
    if (error) {
      return {
        tone: "unavailable",
        badge: "error",
        summary: error instanceof Error ? error.message : "Could not reach Gas City.",
      };
    }
    return pending
      ? { tone: "loading", badge: "...", summary: "Contacting the configured supervisor." }
      : { tone: "unavailable", badge: "error", summary: "No supervisor data." };
  }
  const detail = data.diagnostics.map((item) => item.message).join(" ");
  if (data.state === "not-configured") {
    return {
      tone: "unconfigured",
      badge: "setup",
      summary: detail || "Gas City is not configured.",
    };
  }
  if (data.state !== "available" || !data.supervisor) {
    return {
      tone: "unavailable",
      badge: "offline",
      summary: detail || `Supervisor state: ${data.state}.`,
    };
  }
  const { runningCityCount, cityCount } = data.supervisor;
  return {
    tone: data.diagnostics.length > 0 ? "warning" : "healthy",
    badge: `${runningCityCount}/${cityCount}`,
    summary:
      detail ||
      `${runningCityCount} of ${cityCount} ${cityCount === 1 ? "city" : "cities"} running.`,
  };
}
