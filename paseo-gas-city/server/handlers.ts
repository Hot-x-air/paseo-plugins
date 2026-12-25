import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginSettings } from "@getpaseo/plugin/server";
import {
  AttentionListSchema,
  CityRigSnapshotSchema,
  ConvoyListSchema,
  DispatchResultSchema,
  type discoverSupervisor,
  type dispatchWork,
  EventListSchema,
  GAS_CITY_LIMITS,
  type GasCityDiagnostic,
  type GasCitySettings,
  type gasCitySettings,
  type getCityRigSnapshot,
  type getWorkDetail,
  type listAttention,
  type listConvoys,
  type listEvents,
  type listSessions,
  type listWork,
  type performSessionAction,
  type resolveWorkspaceRig,
  SessionActionResultSchema,
  SessionListSchema,
  SupervisorDiscoverySchema,
  WorkDetailSchema,
  WorkListSchema,
} from "../shared";
import {
  GasCityClient,
  GasCityClientError,
  type UpstreamBead,
  type UpstreamCity,
  type UpstreamConvoy,
  type UpstreamEvent,
  UpstreamEventSchema,
  type UpstreamRig,
  type UpstreamSession,
  type UpstreamStatus,
  type UpstreamWorkItem,
} from "./gas-city-client";
import { mapWorkspaceToRig } from "./workspace-mapping";

export interface GasCityHandlerDependencies {
  createClient?: (settings: GasCitySettings) => GasCityClient;
  now?: () => Date;
}

type GasCitySettingsHandle = PluginSettings<typeof gasCitySettings.schema>;

export interface GasCityHandlers {
  discoverSupervisor(
    input: RpcInput<typeof discoverSupervisor>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof discoverSupervisor>>;
  resolveWorkspaceRig(
    input: RpcInput<typeof resolveWorkspaceRig>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof resolveWorkspaceRig>>;
  getCityRigSnapshot(
    input: RpcInput<typeof getCityRigSnapshot>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof getCityRigSnapshot>>;
  listSessions(
    input: RpcInput<typeof listSessions>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof listSessions>>;
  listConvoys(
    input: RpcInput<typeof listConvoys>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof listConvoys>>;
  listWork(
    input: RpcInput<typeof listWork>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof listWork>>;
  getWorkDetail(
    input: RpcInput<typeof getWorkDetail>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof getWorkDetail>>;
  listEvents(
    input: RpcInput<typeof listEvents>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof listEvents>>;
  listAttention(
    input: RpcInput<typeof listAttention>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof listAttention>>;
  dispatchWork(
    input: RpcInput<typeof dispatchWork>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof dispatchWork>>;
  performSessionAction(
    input: RpcInput<typeof performSessionAction>,
    context: PluginHandlerContext,
  ): Promise<RpcOutput<typeof performSessionAction>>;
}

function diagnostic(code: string, message: string, retryable: boolean): GasCityDiagnostic {
  return { code, message, retryable };
}

function nullable(value: string | undefined): string | null {
  return value && value.length > 0 ? value : null;
}

function refreshedAt(now: () => Date): string {
  return now().toISOString();
}

function publicMessage(action: string, error: unknown): string {
  if (error instanceof GasCityClientError) {
    if (error.code === "invalid-endpoint" || error.code === "endpoint-not-allowed") {
      return "Gas City endpoint configuration is invalid.";
    }
    if (error.code === "invalid-response" || error.code === "response-too-large") {
      return "Gas City returned an invalid response.";
    }
    if (error.code === "timeout") return "Gas City request timed out.";
    if (error.code === "unreachable") return "Gas City supervisor is unreachable.";
    if (error.code === "canceled") return "Gas City request was canceled.";
    return "Gas City request failed.";
  }
  return `Unable to ${action}. Check Paseo plugin logs for details.`;
}

function logFailure(label: string, action: string, error: unknown) {
  console.error(
    label,
    error instanceof GasCityClientError
      ? { action, code: error.code, correlationId: error.correlationId, status: error.status }
      : { action, error },
  );
}

function safeError(action: string, error: unknown): Error {
  logFailure("[paseo-gas-city] RPC failed", action, error);
  return new Error(publicMessage(action, error));
}

// Gas City's mail count has a 1 s budget and is often slow; it says nothing about the city's work.
function isMailOnlyPartial(status: UpstreamStatus): boolean {
  const errors = status.partial_errors ?? [];
  return (
    Boolean(status.partial) &&
    errors.length > 0 &&
    errors.every((error) => /^mail:/i.test(error.trim()))
  );
}

function blockingPartial(status: UpstreamStatus): boolean {
  return Boolean(status.partial) && !isMailOnlyPartial(status);
}

function metadataString(bead: { metadata?: Record<string, unknown> } | null, key: string) {
  const value = bead?.metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function trackedIds(bead: { dependencies?: { depends_on_id: string; type?: string }[] | null }) {
  return (bead.dependencies ?? [])
    .filter(({ type }) => type === "tracks")
    .map(({ depends_on_id }) => depends_on_id);
}

const PLUMBING_TITLE = /^(input convoy for |sling-)/i;

// Gas City marks auto-created convoys gc.synthetic; sling convoys carry no marker, so fall back to the title.
function isPlumbingConvoy(convoy: UpstreamConvoy): boolean {
  return metadataString(convoy, "gc.synthetic") === "true" || PLUMBING_TITLE.test(convoy.title);
}

const PLUMBING_TYPES = new Set(["session", "message", "convoy", "molecule"]);

// Gas City keeps sessions, mail, formula steps and wisps (nudges, order runs) in the bead store;
// none of them is work to read.
function isPlumbingBead(item: UpstreamWorkItem): boolean {
  return (
    PLUMBING_TYPES.has(item.issue_type) ||
    item.id.includes("-wisp-") ||
    metadataString(item, "gc.root_bead_id") !== null ||
    metadataString(item, "gc.kind") !== null
  );
}

type UpstreamSessions = Awaited<ReturnType<GasCityClient["sessions"]>>;

/** Maps a session ID (the assignee Gas City records on beads) to the agent's name. */
function agentNames(sessions: UpstreamSessions | null) {
  const names = new Map<string, string>();
  for (const session of sessions?.items ?? []) {
    const name = session.agent_name || session.alias || session.title;
    if (name) names.set(session.id, name);
  }
  return (assignee: string | undefined | null) =>
    assignee ? (names.get(assignee) ?? assignee) : null;
}

const LOOKUP_CONCURRENCY = 8;
// Bounds bead lookups per request; the rest keep their IDs and no progress.
const MAX_ENRICHED_ROWS = 100;
const BEAD_CACHE_TTL_MS = 15_000;
const BEAD_CACHE_MAX = 2_000;

async function mapBounded<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, items.length) }, worker));
  return results;
}

function discoveryFailure(error: unknown, now: () => Date): RpcOutput<typeof discoverSupervisor> {
  const invalid =
    error instanceof GasCityClientError &&
    (error.code === "invalid-response" || error.code === "response-too-large");
  const configuration =
    error instanceof GasCityClientError &&
    (error.code === "invalid-endpoint" || error.code === "endpoint-not-allowed");
  const code = configuration ? "invalid-endpoint" : invalid ? "invalid-response" : "unreachable";
  const message = configuration
    ? "The Gas City endpoint configuration is invalid."
    : invalid
      ? "The Gas City supervisor returned an invalid response."
      : "The Gas City supervisor is unreachable.";
  if (error instanceof GasCityClientError) {
    console.error("[paseo-gas-city] Supervisor discovery failed", {
      code: error.code,
      correlationId: error.correlationId,
      status: error.status,
    });
  }
  return SupervisorDiscoverySchema.parse({
    state: configuration ? "not-configured" : invalid ? "invalid-response" : "unreachable",
    supervisor: null,
    cities: [],
    diagnostics: [diagnostic(code, message, !configuration)],
    refreshedAt: refreshedAt(now),
  });
}

function citySummary(city: UpstreamCity) {
  return {
    name: city.name,
    path: city.path,
    running: city.running,
    status: nullable(city.status),
    error: nullable(city.error),
    completedPhases: city.phases_completed ?? [],
  };
}

function rigSummary(rig: UpstreamRig) {
  return {
    name: rig.name,
    path: rig.path,
    prefix: nullable(rig.prefix),
    suspended: rig.suspended,
    agentCount: rig.agent_count,
    runningAgentCount: rig.running_count,
    defaultBranch: nullable(rig.default_branch),
    lastActivityAt: nullable(rig.last_activity),
    git: rig.git
      ? {
          branch: rig.git.branch,
          clean: rig.git.clean,
          changedFiles: rig.git.changed_files,
          ahead: rig.git.ahead,
          behind: rig.git.behind,
        }
      : null,
  };
}

function submissionKinds(session: UpstreamSession): string[] {
  const capabilities = session.submission_capabilities;
  if (!capabilities) return [];
  return Object.entries(capabilities)
    .filter((entry): entry is [string, true] => entry[1] === true)
    .map(([name]) => name)
    .slice(0, GAS_CITY_LIMITS.diagnostics);
}

function sessionItem(
  cityName: string,
  session: UpstreamSession,
  needsInput: boolean,
  work: UpstreamBead | null,
) {
  return {
    id: session.id,
    cityName,
    rigName: nullable(session.rig),
    template: session.template,
    state: session.state,
    title: session.title,
    agentName: nullable(session.agent_name),
    role: nullable(session.pool) ?? nullable(session.template),
    provider: nullable(session.provider), // control-dispatcher sessions have no LLM provider
    system: !session.provider,
    needsInput,
    sessionName: session.session_name,
    createdAt: session.created_at,
    lastActiveAt: nullable(session.last_active),
    attached: session.attached,
    running: session.running,
    configuredNamedSession: session.configured_named_session ?? false,
    activity: nullable(session.activity),
    activeBeadId: nullable(session.active_bead),
    activeWorkId: work?.id ?? null,
    activeWorkTitle: work ? nullable(work.title) : null,
    model: nullable(session.model),
    kind: nullable(session.kind ?? session.agent_kind),
    submissionKinds: submissionKinds(session),
  };
}

function convoyItem(cityName: string, convoy: UpstreamConvoy, rigs: readonly UpstreamRig[]) {
  const explicitRig = metadataString(convoy, "rig");
  const rigName = explicitRig && rigs.some(({ name }) => name === explicitRig) ? explicitRig : null;
  return {
    id: convoy.id,
    cityName,
    rigName,
    title: convoy.title,
    status: convoy.status,
    priority: convoy.priority ?? null,
    assignee: nullable(convoy.assignee),
    createdAt: convoy.created_at,
    updatedAt: nullable(convoy.updated_at),
    totalWork: null as number | null,
    closedWork: null as number | null,
    blocked: convoy.is_blocked ?? false,
    plumbing: isPlumbingConvoy(convoy),
  };
}

function workItem(
  cityName: string,
  rigName: string | null,
  item: UpstreamWorkItem,
  agentName: ReturnType<typeof agentNames>,
) {
  return {
    id: item.id,
    cityName,
    rigName,
    title: item.title,
    status: item.status,
    type: item.issue_type,
    priority: item.priority ?? null,
    assignee: agentName(item.assignee),
    createdAt: item.created_at,
    updatedAt: nullable(item.updated_at),
    blocked: item.is_blocked ?? null,
  };
}

function upstreamListTruncated(response: {
  items: readonly unknown[] | null;
  total: number;
  next_cursor?: string;
  partial?: boolean;
}): boolean {
  return (
    Boolean(response.next_cursor) ||
    Boolean(response.partial) ||
    response.total > (response.items?.length ?? 0)
  );
}

function eventMetadata(event: UpstreamEvent) {
  const metadata: Record<string, string | number | boolean | null> = {};
  if (
    typeof event.payload === "object" &&
    event.payload !== null &&
    !Array.isArray(event.payload)
  ) {
    for (const [key, value] of Object.entries(event.payload)) {
      if (
        Object.keys(metadata).length < GAS_CITY_LIMITS.metadataEntries &&
        (typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean" ||
          value === null)
      ) {
        metadata[key] = value;
      }
    }
  }
  for (const [key, value] of [
    ["session_id", event.session_id],
    ["run_id", event.run_id],
    ["step_id", event.step_id],
  ] as const) {
    if (value && Object.keys(metadata).length < GAS_CITY_LIMITS.metadataEntries)
      metadata[key] = value;
  }
  return metadata;
}

function eventItem(event: UpstreamEvent, fallbackCity: string | null) {
  return {
    cityName: nullable(event.city) ?? fallbackCity,
    sequence: event.seq,
    type: event.type,
    actor: nullable(event.actor),
    subject: nullable(event.subject ?? event.session_id ?? event.run_id),
    message: nullable(event.message),
    timestamp: event.ts,
    metadata: eventMetadata(event),
  };
}

function parseEventItems(items: readonly unknown[] | null, fallbackCity: string | null) {
  const parsed = [];
  let dropped = 0;
  for (const item of items ?? []) {
    const result = UpstreamEventSchema.safeParse(item);
    if (result.success) parsed.push(eventItem(result.data, fallbackCity));
    else dropped += 1;
  }
  return { items: parsed, dropped };
}

function requireMutations(settings: GasCitySettings, confirmed: boolean) {
  if (!settings.mutationsEnabled) {
    throw new Error("Gas City mutations are disabled by the interactive safety interlock.");
  }
  if (!confirmed) throw new Error("Gas City mutation requires explicit confirmation.");
}

async function workspacePath(
  workspaceId: string,
  context: PluginHandlerContext,
): Promise<string | null> {
  const workspace = await context.paseo.workspaces.ref(workspaceId).refresh();
  return workspace?.workspaceDirectory ?? null;
}

export function createGasCityHandlers(
  settingsHandle: GasCitySettingsHandle,
  dependencies: GasCityHandlerDependencies = {},
): GasCityHandlers {
  const createClient =
    dependencies.createClient ??
    ((settings) =>
      new GasCityClient({
        endpointUrl: settings.endpointUrl,
        allowRemoteEndpoint: settings.allowRemoteEndpoint,
      }));
  const now = dependencies.now ?? (() => new Date());
  // shortcut: whole-map clear when full; move to an LRU if one city keeps more than 2,000 beads hot.
  const beadCache = new Map<string, { at: number; bead: UpstreamBead | null }>();

  /** One bead by ID, cached briefly; null when it is missing or the lookup fails. */
  const lookupBead = async (client: GasCityClient, cityName: string, id: string) => {
    const key = `${client.endpoint.href}|${cityName}|${id}`;
    const at = now().getTime();
    const cached = beadCache.get(key);
    if (cached && at - cached.at < BEAD_CACHE_TTL_MS) return cached.bead;
    try {
      const bead = await client.bead(cityName, id);
      if (beadCache.size >= BEAD_CACHE_MAX) beadCache.clear();
      beadCache.set(key, { at, bead });
      return bead;
    } catch (error) {
      if (error instanceof GasCityClientError && error.status === 404) {
        beadCache.set(key, { at, bead: null });
      } else {
        logFailure("[paseo-gas-city] Bead lookup failed", "look up a bead", error);
      }
      return null;
    }
  };

  /**
   * The work bead a session is on. A session's active bead is usually a formula step
   * ("Read assignment, implement..."); the real work hangs off the step's root workflow
   * through its input convoy: step -> gc.root_bead_id -> gc.input_convoy_id -> tracks.
   */
  const resolveWork = async (client: GasCityClient, cityName: string, beadId: string) => {
    const bead = await lookupBead(client, cityName, beadId);
    const rootId = metadataString(bead, "gc.root_bead_id");
    if (!bead || !rootId || rootId === bead.id) return bead;
    const root = await lookupBead(client, cityName, rootId);
    const convoyId =
      metadataString(root, "gc.input_convoy_id") ?? metadataString(root, "gc.var.convoy_id");
    const convoy = convoyId ? await lookupBead(client, cityName, convoyId) : null;
    const workId = convoy ? trackedIds(convoy)[0] : undefined;
    const work = workId ? await lookupBead(client, cityName, workId) : null;
    return work ?? bead;
  };

  const resources = async () => {
    const state = await settingsHandle.read();
    if (state.status !== "ready") throw new Error(`Gas City settings are invalid: ${state.error}`);
    const settings = state.values;
    return { settings, client: createClient(settings) };
  };

  return {
    async discoverSupervisor(_input) {
      try {
        const { client } = await resources();
        const [health, cities] = await Promise.all([client.health(), client.cities()]);
        return SupervisorDiscoverySchema.parse({
          state: "available",
          supervisor: {
            endpointUrl: client.endpoint.href.replace(/\/$/, ""),
            version: nullable(health.version),
            buildId: nullable(health.build_id),
            uptimeSeconds: health.uptime_sec,
            cityCount: health.cities_total,
            runningCityCount: health.cities_running,
          },
          cities: (cities.items ?? []).map(citySummary),
          diagnostics: [],
          refreshedAt: refreshedAt(now),
        });
      } catch (error) {
        return discoveryFailure(error, now);
      }
    },

    async resolveWorkspaceRig(input, context) {
      const { settings, client } = await resources();
      try {
        const [path, cityResponse] = await Promise.all([
          workspacePath(input.workspaceId, context),
          client.cities(),
        ]);
        const cities = cityResponse.items ?? [];
        const rigPairs = await Promise.all(
          cities
            .filter(({ running }) => running)
            .map(async (city) => [city.name, await client.rigs(city.name)] as const),
        );
        const rigsByCity = new Map(
          rigPairs.map(([cityName, response]) => [cityName, response.items ?? []] as const),
        );
        return await mapWorkspaceToRig({
          workspaceId: input.workspaceId,
          workspacePath: path,
          cities,
          rigsByCity,
          overrides: settings.workspaceMappings,
        });
      } catch (error) {
        console.error("[paseo-gas-city] Workspace mapping failed", {
          code: error instanceof GasCityClientError ? error.code : "internal",
          correlationId: error instanceof GasCityClientError ? error.correlationId : null,
        });
        return {
          state: "unavailable",
          workspaceId: input.workspaceId,
          workspacePath: null,
          cityName: null,
          rigName: null,
          rigPath: null,
          source: null,
          candidates: [],
          diagnostics: [
            diagnostic(
              "mapping-unavailable",
              "Gas City rig mapping is temporarily unavailable.",
              true,
            ),
          ],
        };
      }
    },
    async getCityRigSnapshot(input, _context) {
      const { client } = await resources();
      try {
        const [cities, status, rigs] = await Promise.all([
          client.cities(),
          client.cityStatus(input.cityName),
          client.rigs(input.cityName),
        ]);
        const city = (cities.items ?? []).find(({ name }) => name === input.cityName);
        const diagnostics: GasCityDiagnostic[] = [];
        const statusPartial = blockingPartial(status);
        if (statusPartial) {
          const detail = (status.partial_errors ?? []).join("; ");
          diagnostics.push(
            diagnostic(
              "partial-status",
              `Gas City reported an incomplete city snapshot${detail ? `: ${detail}` : "."}`.slice(
                0,
                GAS_CITY_LIMITS.errorMessage,
              ),
              true,
            ),
          );
        }
        const rigItems = rigs.items ?? [];
        const selectedRig = input.rigName
          ? (rigItems.find(({ name }) => name === input.rigName) ?? null)
          : null;
        if (input.rigName && !selectedRig) {
          diagnostics.push(
            diagnostic("rig-not-found", "The requested Gas City rig was not found.", false),
          );
        }
        return CityRigSnapshotSchema.parse({
          city: {
            name: city?.name ?? status.name,
            path: city?.path ?? status.path,
            running: city?.running ?? true,
            status: nullable(city?.status),
            error: nullable(city?.error),
            completedPhases: city?.phases_completed ?? [],
            suspended: status.suspended,
            uptimeSeconds: status.uptime_sec,
            agents: {
              total: status.agents.total,
              running: status.agents.running,
              suspended: status.agents.suspended,
              quarantined: status.agents.quarantined,
            },
            sessions: status.session_counts_detail ?? { active: 0, suspended: 0 },
            work: {
              open: status.work.open,
              ready: status.work.ready,
              inProgress: status.work.in_progress,
            },
            totalsScope: "city",
          },
          rig: selectedRig ? rigSummary(selectedRig) : null,
          rigs: rigItems.map(rigSummary),
          partial: statusPartial || (input.rigName !== null && selectedRig === null),
          diagnostics,
          notes: isMailOnlyPartial(status) ? ["Mail count unavailable (Gas City was slow)."] : [],
          refreshedAt: refreshedAt(now),
        });
      } catch (error) {
        throw safeError("load the Gas City snapshot", error);
      }
    },

    async listSessions(input) {
      const { client } = await resources();
      try {
        const [response, pending] = await Promise.all([
          client.sessions(input.cityName),
          client.pending(input.cityName).catch(() => null),
        ]);
        const waiting = new Set((pending?.items ?? []).map(({ session_id }) => session_id));
        const scoped = (response.items ?? []).filter(
          (session) => input.rigName === null || session.rig === input.rigName,
        );
        const items = await mapBounded(scoped, async (session, index) => {
          const work =
            session.active_bead && index < MAX_ENRICHED_ROWS
              ? await resolveWork(client, input.cityName, session.active_bead)
              : null;
          return sessionItem(input.cityName, session, waiting.has(session.id), work);
        });
        return SessionListSchema.parse({
          scope: input.rigName === null ? "city" : "rig",
          items,
          truncated: upstreamListTruncated(response),
          refreshedAt: refreshedAt(now),
        });
      } catch (error) {
        throw safeError("list Gas City sessions", error);
      }
    },

    async listConvoys(input) {
      const { client } = await resources();
      try {
        const [response, rigs, sessions] = await Promise.all([
          client.convoys(input.cityName),
          client.rigs(input.cityName),
          client.sessions(input.cityName).catch(() => null),
        ]);
        const rigItems = rigs.items ?? [];
        const agentName = agentNames(sessions);
        const scoped = (response.items ?? [])
          .map((convoy) => ({ convoy, item: convoyItem(input.cityName, convoy, rigItems) }))
          .filter(
            ({ item }) =>
              input.rigName === null || item.rigName === null || item.rigName === input.rigName,
          );
        const visible = input.includePlumbing
          ? scoped
          : scoped.filter(({ item }) => !item.plumbing);
        const items = await mapBounded(visible, async ({ convoy, item }, index) => {
          if (index >= MAX_ENRICHED_ROWS) return item;
          const tracked: UpstreamBead[] = [];
          for (const id of trackedIds(convoy).slice(0, GAS_CITY_LIMITS.diagnostics)) {
            const bead = await lookupBead(client, input.cityName, id);
            if (bead) tracked.push(bead);
          }
          if (tracked.length === 0) return item;
          const only = tracked.length === 1 ? tracked[0] : undefined;
          return {
            ...item,
            // "input convoy for gc-x" says nothing; the tracked bead's title says what the work is.
            title: item.plumbing && only?.title ? only.title : item.title,
            assignee: item.assignee ?? agentName(tracked.find((bead) => bead.assignee)?.assignee),
            totalWork: tracked.length,
            closedWork: tracked.filter(({ status }) => status === "closed").length,
          };
        });
        return ConvoyListSchema.parse({
          scope: input.rigName === null ? "city" : "rig-and-unattributed",
          items,
          hiddenPlumbing: scoped.length - visible.length,
          truncated: upstreamListTruncated(response),
          refreshedAt: refreshedAt(now),
        });
      } catch (error) {
        throw safeError("list Gas City convoys", error);
      }
    },

    async listWork(input) {
      const { settings, client } = await resources();
      try {
        // The bead list is newest first, so in-progress work is read apart or new beads push it out.
        const [inProgress, open, sessions] = await Promise.all([
          client.work(input.cityName, input.rigName, "in_progress"),
          client.work(input.cityName, input.rigName, "open"),
          client.sessions(input.cityName).catch(() => null),
        ]);
        const agentName = agentNames(sessions);
        // Keyed by ID: a bead that changes status between the two reads is in both.
        const work = new Map(
          [...(open.items ?? []), ...(inProgress.items ?? [])]
            .filter((item) => !isPlumbingBead(item))
            .map((item) => [item.id, item] as const),
        );
        const items = [...work.values()].sort(
          (left, right) =>
            Number(right.status === "in_progress") - Number(left.status === "in_progress"),
        );
        return WorkListSchema.parse({
          scope: input.rigName === null ? "city" : "rig",
          items: items
            .slice(0, settings.eventLimit)
            .map((item) => workItem(input.cityName, input.rigName, item, agentName)),
          truncated:
            items.length > settings.eventLimit ||
            upstreamListTruncated(inProgress) ||
            upstreamListTruncated(open),
          partial: Boolean(inProgress.partial) || Boolean(open.partial),
          refreshedAt: refreshedAt(now),
        });
      } catch (error) {
        throw safeError("list Gas City work", error);
      }
    },

    async getWorkDetail(input) {
      const { client } = await resources();
      try {
        const [bead, sessions] = await Promise.all([
          client.bead(input.cityName, input.id),
          client.sessions(input.cityName).catch(() => null),
        ]);
        const agentName = agentNames(sessions);
        const tracked = await mapBounded(
          trackedIds(bead).slice(0, GAS_CITY_LIMITS.diagnostics),
          (id) => lookupBead(client, input.cityName, id),
        );
        return WorkDetailSchema.parse({
          id: bead.id,
          cityName: input.cityName,
          title: bead.title || bead.id,
          description: bead.description ? bead.description.slice(0, GAS_CITY_LIMITS.message) : null,
          status: bead.status,
          type: bead.issue_type,
          priority: bead.priority ?? null,
          owner: agentName(bead.assignee),
          updatedAt: nullable(bead.updated_at),
          tracked: tracked
            .filter((entry): entry is UpstreamBead => entry !== null)
            .map((entry) => ({
              id: entry.id,
              title: entry.title || entry.id,
              status: entry.status,
            })),
        });
      } catch (error) {
        throw safeError("load the Gas City bead", error);
      }
    },

    async listEvents(input) {
      const { settings, client } = await resources();
      try {
        if (input.scope === "supervisor") {
          const response = await client.supervisorEvents(settings.eventLimit);
          const events = parseEventItems(response.items, null);
          return EventListSchema.parse({
            scope: "supervisor-head",
            items: events.items,
            cursor: null,
            truncated: events.dropped > 0 || response.total > events.items.length,
            refreshedAt: refreshedAt(now),
          });
        }
        const response = await client.cityEvents(input.cityName, input.cursor, settings.eventLimit);
        const events = parseEventItems(response.items, input.cityName);
        return EventListSchema.parse({
          scope: "city",
          items: events.items,
          cursor: nullable(response.next_cursor),
          truncated: events.dropped > 0 || upstreamListTruncated(response),
          refreshedAt: refreshedAt(now),
        });
      } catch (error) {
        throw safeError("list Gas City events", error);
      }
    },

    async listAttention(input) {
      const { client } = await resources();
      try {
        const labels = ["city status", "sessions", "convoys", "pending input", "rigs"];
        const settled = await Promise.allSettled([
          client.cityStatus(input.cityName),
          client.sessions(input.cityName),
          client.convoys(input.cityName),
          client.pending(input.cityName),
          client.rigs(input.cityName),
        ]);
        const failed = settled.flatMap((result, index) =>
          result.status === "rejected" ? [{ label: labels[index], error: result.reason }] : [],
        );
        // One slow or broken source must not hide the rest; only when all fail is it an error.
        if (failed.length === settled.length) throw failed[0]?.error;
        const ok = <T>(result: PromiseSettledResult<T>) =>
          result.status === "fulfilled" ? result.value : null;
        const status = ok(settled[0]);
        const sessions = ok(settled[1]);
        const convoys = ok(settled[2]);
        const pending = ok(settled[3]);
        const rigs = ok(settled[4]);
        const observedAt = refreshedAt(now);
        const sessionById = new Map(
          (sessions?.items ?? []).map((session) => [session.id, session]),
        );
        const rigItems = rigs?.items ?? [];
        const items: Array<{
          id: string;
          cityName: string;
          rigName: string | null;
          kind: "city" | "rig" | "session" | "convoy" | "work";
          severity: "info" | "warning" | "critical";
          code: string;
          title: string;
          message: string;
          requestId: string | null;
          resourceId: string | null;
          observedAt: string;
        }> = [];
        for (const { label, error } of failed) {
          logFailure("[paseo-gas-city] Attention source unavailable", `read ${label}`, error);
          items.push({
            id: `city:${input.cityName}:unavailable:${label}`,
            cityName: input.cityName,
            rigName: null,
            kind: "city",
            severity: "info",
            code: "source-unavailable",
            title: `Could not check ${label}`,
            message: publicMessage(`read ${label}`, error),
            requestId: null,
            resourceId: input.cityName,
            observedAt,
          });
        }
        if (status?.suspended) {
          items.push({
            id: `city:${input.cityName}:suspended`,
            cityName: input.cityName,
            rigName: null,
            kind: "city",
            severity: "warning",
            code: "city-suspended",
            title: `${input.cityName} is suspended`,
            message: "The city will not reconcile work until it is resumed.",
            requestId: null,
            resourceId: input.cityName,
            observedAt,
          });
        }
        if (status && status.agents.quarantined > 0) {
          items.push({
            id: `city:${input.cityName}:quarantined`,
            cityName: input.cityName,
            rigName: null,
            kind: "city",
            severity: "critical",
            code: "agents-quarantined",
            title: "Agents are quarantined",
            message: `${status.agents.quarantined} agent(s) require operator attention.`,
            requestId: null,
            resourceId: input.cityName,
            observedAt,
          });
        }
        if (status && blockingPartial(status)) {
          items.push({
            id: `city:${input.cityName}:partial`,
            cityName: input.cityName,
            rigName: null,
            kind: "city",
            severity: "warning",
            code: "partial-status",
            title: "City status is incomplete",
            message:
              `Gas City status backends did not respond: ${(status.partial_errors ?? []).join("; ") || "unknown"}`.slice(
                0,
                GAS_CITY_LIMITS.message,
              ),
            requestId: null,
            resourceId: input.cityName,
            observedAt,
          });
        }
        for (const entry of pending?.items ?? []) {
          const session = sessionById.get(entry.session_id);
          if (input.rigName !== null && session?.rig !== input.rigName) continue;
          items.push({
            id: `session:${entry.session_id}:pending:${entry.request_id}`,
            cityName: input.cityName,
            rigName: nullable(session?.rig),
            kind: "session",
            severity: "warning",
            code: "interaction-pending",
            title: `${session?.agent_name || session?.title || entry.session_id} needs input`,
            message: `The session is waiting for an operator response (${entry.kind}).`,
            requestId: entry.request_id,
            resourceId: entry.session_id,
            observedAt,
          });
        }
        for (const convoy of convoys?.items ?? []) {
          if (!convoy.is_blocked) continue;
          const rigName = convoyItem(input.cityName, convoy, rigItems).rigName;
          if (input.rigName !== null && rigName !== null && rigName !== input.rigName) continue;
          items.push({
            id: `convoy:${convoy.id}:blocked`,
            cityName: input.cityName,
            rigName,
            kind: "convoy",
            severity: "warning",
            code: "convoy-blocked",
            title: `${convoy.title} is blocked`,
            message: "The convoy has unresolved dependencies.",
            requestId: null,
            resourceId: convoy.id,
            observedAt,
          });
        }
        const upstreamTruncated = [sessions, convoys, pending, rigs].some(
          (response) => response !== null && upstreamListTruncated(response),
        );
        const truncated =
          items.length > GAS_CITY_LIMITS.attentionItems || upstreamTruncated || failed.length > 0;
        return AttentionListSchema.parse({
          items: items.slice(0, GAS_CITY_LIMITS.attentionItems),
          scope: input.rigName === null ? "city" : "city-and-rig",
          truncated,
          refreshedAt: observedAt,
        });
      } catch (error) {
        throw safeError("derive Gas City attention", error);
      }
    },

    async dispatchWork(input) {
      const { settings, client } = await resources();
      const request = input.request;
      requireMutations(settings, request.confirmed);
      const target = request.target;
      const scope = target.rigName
        ? { rig: target.rigName, scope_kind: "rig", scope_ref: target.rigName }
        : {};
      const body =
        request.kind === "bead"
          ? {
              ...scope,
              target: target.agent,
              bead: request.beadId,
              reassign: request.reassign,
              owned: request.owned,
              force: request.force,
              no_formula: request.noFormula,
              no_convoy: request.noConvoy,
              merge: request.merge,
            }
          : {
              ...scope,
              target: target.agent,
              formula: request.formula,
              title: request.title,
              attached_bead_id: request.attachedBeadId ?? undefined,
              vars: Object.fromEntries(
                Object.entries(request.variables).map(([key, value]) => [key, String(value)]),
              ),
              force: request.force,
              merge: request.merge,
            };
      try {
        const result = await client.sling(target.cityName, body);
        return DispatchResultSchema.parse({
          status: result.status,
          target: result.target,
          beadId: nullable(result.bead),
          formula: nullable(result.formula),
          workflowId: nullable(result.workflow_id),
          rootBeadId: nullable(result.root_bead_id),
          dashboardUrl: nullable(result.dashboard_url),
          warnings: result.warnings ?? [],
        });
      } catch (error) {
        throw safeError("dispatch Gas City work", error);
      }
    },

    async performSessionAction(input) {
      const { settings, client } = await resources();
      const request = input.request;
      requireMutations(settings, request.confirmed);
      let action: string = request.action;
      let body: unknown;
      if (request.action === "message") body = { message: request.message };
      if (request.action === "submit") body = { message: request.message, intent: request.intent };
      if (request.action === "respond") {
        body = {
          request_id: request.requestId,
          action: request.response,
          text: request.text ?? undefined,
          metadata: Object.fromEntries(
            Object.entries(request.metadata).map(([key, value]) => [key, String(value)]),
          ),
        };
      }
      if (request.action === "message") action = "messages";
      try {
        const result = await client.sessionAction(
          request.cityName,
          request.sessionId,
          action,
          body,
        );
        return SessionActionResultSchema.parse({
          status: result.status,
          sessionId: result.id ?? request.sessionId,
          requestId: nullable(result.request_id),
          eventCursor: result.event_cursor === undefined ? null : String(result.event_cursor),
        });
      } catch (error) {
        throw safeError("perform the Gas City session action", error);
      }
    },
  };
}
