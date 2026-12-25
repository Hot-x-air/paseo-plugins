import type { PluginHandlerContext, PluginSettings } from "@getpaseo/plugin/server";
import { describe, expect, test } from "vitest";
import { GasCityClient } from "../server/gas-city-client";
import { createGasCityHandlers } from "../server/handlers";
import { type GasCitySettings, GasCitySettingsSchema, type gasCitySettings } from "../shared";

// Shapes copied from live /v0/city/gascity-city responses on 2026-12-16, with private paths replaced.
const city = "gascity-city";
const now = () => new Date("2026-12-16T11:00:00Z");

function jsonResponse(value: unknown) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const cities = {
  items: [{ name: city, path: "/city", running: true, status: "running", phases_completed: [] }],
  total: 1,
};

const statusWithMailPartial = {
  name: city,
  path: "/city",
  version: "dev",
  uptime_sec: 162439,
  suspended: false,
  agent_count: 24,
  rig_count: 1,
  running: 6,
  agents: { total: 24, running: 6, suspended: 1, quarantined: 0 },
  rigs: { total: 1, suspended: 0 },
  work: { in_progress: 184, ready: 989, open: 1502 },
  mail: { unread: 0, total: 0 },
  beads: { beads_store: "NativeDoltStore", native_store_eligible: true },
  dolt_version: "2.7.2",
  beads_version: "1.3.4",
  partial: true,
  partial_errors: ["mail: count timed out after 1s"],
};

const rigs = {
  items: [
    {
      name: "city",
      path: "/work/rigs/city",
      prefix: "cty",
      suspended: false,
      agent_count: 3,
      running_count: 1,
      default_branch: "main",
      default_sling_target: "city/gastown.polecat",
      last_activity: "2026-12-16T10:58:00Z",
      git: { branch: "main", clean: true, changed_files: 0, ahead: 0, behind: 0 },
    },
  ],
  total: 1,
};

const sessions = {
  items: [
    {
      id: "gc-wisp-nz7pmdd",
      template: "core.control-dispatcher",
      state: "active",
      title: "core.control-dispatcher",
      alias: "core.control-dispatcher",
      provider: "",
      session_name: "core__control-dispatcher-gc-wisp-nz7pmdd",
      created_at: "2026-12-16T08:00:00Z",
      last_active: "2026-12-16T10:59:00Z",
      attached: false,
      agent_kind: "agent",
      agent_name: "core.control-dispatcher",
      running: true,
      activity: "idle",
      configured_named_session: true,
    },
    {
      id: "gc-wisp-zupuqh5",
      template: "reviewer",
      state: "active",
      title: "reviewer",
      alias: "reviewer",
      provider: "pi",
      session_name: "reviewer-gc-wisp-zupuqh5",
      created_at: "2026-12-16T10:48:00Z",
      last_active: "2026-12-16T11:13:00Z",
      attached: false,
      agent_kind: "agent",
      agent_name: "reviewer",
      running: true,
      active_bead: "gc-9ipsqx",
      activity: "in-turn",
      model: "gpt-5.6",
      configured_named_session: false,
    },
  ],
  total: 2,
};

const pending = {
  items: [{ session_id: "gc-wisp-zupuqh5", request_id: "req-1", kind: "permission" }],
  total: 1,
};

// Two auto-created convoys (one marked gc.synthetic, one titled sling-...) and one real convoy.
const convoys = {
  items: [
    {
      id: "gc-fkoru6",
      title: "input convoy for gc-iml96y",
      status: "open",
      issue_type: "convoy",
      created_at: "2026-12-16T10:48:45Z",
      metadata: { "gc.synthetic": "true" },
      dependencies: [{ issue_id: "gc-fkoru6", depends_on_id: "gc-iml96y", type: "tracks" }],
    },
    {
      id: "cty-19i",
      title: "sling-cty-174",
      status: "open",
      issue_type: "convoy",
      created_at: "2026-12-16T09:00:00Z",
      dependencies: [{ issue_id: "cty-19i", depends_on_id: "cty-174", type: "tracks" }],
    },
    {
      id: "cty-release",
      title: "Release gate for dashboard",
      status: "in_progress",
      issue_type: "convoy",
      created_at: "2026-12-16T08:00:00Z",
      priority: 1,
      is_blocked: false,
      dependencies: [
        { issue_id: "cty-release", depends_on_id: "cty-closed", type: "tracks" },
        { issue_id: "cty-release", depends_on_id: "cty-open", type: "tracks" },
      ],
    },
  ],
  total: 3,
};

const beadsById: Record<string, unknown> = {
  // Active bead of the reviewer session: a formula step pointing at its root workflow.
  "gc-9ipsqx": {
    id: "gc-9ipsqx",
    title: "Read assignment, implement, verify, commit, and close",
    status: "in_progress",
    issue_type: "task",
    assignee: "reviewer",
    created_at: "2026-12-16T10:48:45Z",
    metadata: {
      "gc.root_bead_id": "gc-5z3q8a",
      "gc.session_id": "gc-wisp-zupuqh5",
      "gc.step_id": "mol-do-work.do-work",
    },
    dependencies: [{ issue_id: "gc-9ipsqx", depends_on_id: "gc-5z3q8a", type: "tracks" }],
  },
  // Root workflow bead pointing at its input convoy.
  "gc-5z3q8a": {
    id: "gc-5z3q8a",
    title: "mol-do-work",
    status: "in_progress",
    issue_type: "task",
    priority: 1,
    created_at: "2026-12-16T10:48:40Z",
    metadata: { "gc.input_convoy_id": "gc-e18cic", "gc.kind": "workflow" },
  },
  // Input convoy tracking the real work bead.
  "gc-e18cic": {
    id: "gc-e18cic",
    title: "input convoy for gc-iml96y",
    status: "open",
    issue_type: "convoy",
    created_at: "2026-12-16T10:48:45Z",
    metadata: { "gc.synthetic": "true" },
    dependencies: [{ issue_id: "gc-e18cic", depends_on_id: "gc-iml96y", type: "tracks" }],
  },
  "gc-iml96y": {
    id: "gc-iml96y",
    title: "Cold review of PR 325 (P1)",
    status: "open",
    issue_type: "task",
    assignee: "reviewer",
    created_at: "2026-12-16T10:00:00Z",
    description: "Review the pull request and report blocking findings.",
    metadata: { "review.priority": "P1", "review.pr_url": "https://example.test/pr/325" },
  },
  "cty-release": {
    id: "cty-release",
    title: "Release gate for dashboard",
    status: "in_progress",
    issue_type: "convoy",
    priority: 1,
    created_at: "2026-12-16T08:00:00Z",
    dependencies: [
      { issue_id: "cty-release", depends_on_id: "cty-closed", type: "tracks" },
      { issue_id: "cty-release", depends_on_id: "cty-open", type: "tracks" },
    ],
  },
  "cty-174": {
    id: "cty-174",
    title: "Fix dashboard convoy rows",
    status: "open",
    issue_type: "task",
    created_at: "2026-12-16T09:00:00Z",
  },
  "cty-closed": {
    id: "cty-closed",
    title: "Write the migration",
    status: "closed",
    issue_type: "task",
    created_at: "2026-12-16T08:00:00Z",
  },
  "cty-open": {
    id: "cty-open",
    title: "Verify on the phone",
    status: "open",
    issue_type: "task",
    assignee: "reviewer",
    created_at: "2026-12-16T08:30:00Z",
  },
};

// The live bead list on 2026-12-25: the newest rows are sessions, mail, convoys and formula steps.
const row = (id: string, issue_type: string, status: string, metadata = {}) => ({
  id,
  title: id,
  status,
  issue_type,
  created_at: "2026-12-25T01:00:00Z",
  metadata,
});
const inProgressBeads = {
  items: [
    row("root", "task", "in_progress", { "gc.kind": "workflow" }),
    row("step", "task", "in_progress", { "gc.root_bead_id": "root" }),
    row("doing", "task", "in_progress"),
    row("moved", "bug", "in_progress"),
  ],
  total: 4,
};
const openBeads = {
  items: [
    row("seat", "session", "open"),
    row("mail", "message", "open"),
    row("convoy", "convoy", "open"),
    row("patrol", "molecule", "open"),
    row("gc-wisp-7qgd08", "chore", "open"),
    row("moved", "bug", "open"),
    row("next", "chore", "open"),
  ],
  total: 7,
};

function liveFetch(overrides: { failPath?: string } = {}) {
  return (input: string | URL | Request): Promise<Response> => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (overrides.failPath && path === overrides.failPath) {
      return Promise.resolve(new Response("upstream failed", { status: 500 }));
    }
    if (path === "/v0/cities") return Promise.resolve(jsonResponse(cities));
    if (path === `/v0/city/${city}/status`)
      return Promise.resolve(jsonResponse(statusWithMailPartial));
    if (path === `/v0/city/${city}/rigs`) return Promise.resolve(jsonResponse(rigs));
    if (path === `/v0/city/${city}/sessions`) return Promise.resolve(jsonResponse(sessions));
    if (path === `/v0/city/${city}/pending`) return Promise.resolve(jsonResponse(pending));
    if (path === `/v0/city/${city}/convoys`) return Promise.resolve(jsonResponse(convoys));
    if (path === `/v0/city/${city}/beads`) {
      const status = url.searchParams.get("status");
      return Promise.resolve(jsonResponse(status === "in_progress" ? inProgressBeads : openBeads));
    }
    if (path.startsWith(`/v0/city/${city}/bead/`)) {
      const bead = beadsById[path.slice(`/v0/city/${city}/bead/`.length)];
      return Promise.resolve(
        bead ? jsonResponse(bead) : jsonResponse({ title: "not found" }, { status: 404 }),
      );
    }
    return Promise.resolve(jsonResponse({ title: "not found" }, { status: 404 }));
  };
}

function settingsHandle(values: GasCitySettings): PluginSettings<typeof gasCitySettings.schema> {
  return {
    read: async () => ({ status: "ready", revision: "test", values }),
    subscribe: () => () => {},
  };
}

function fixture(overrides: { failPath?: string } = {}) {
  const settings = GasCitySettingsSchema.parse({ mutationsEnabled: false });
  const handlers = createGasCityHandlers(settingsHandle(settings), {
    createClient: (requestSettings) =>
      new GasCityClient({
        endpointUrl: requestSettings.endpointUrl,
        allowRemoteEndpoint: requestSettings.allowRemoteEndpoint,
        fetch: liveFetch(overrides),
      }),
    now,
  });
  const context = {
    paseo: { workspaces: { ref: () => ({ refresh: async () => ({}) }) } },
  } as unknown as PluginHandlerContext;
  return { handlers, context, settings };
}

const scope = { cityName: city, rigName: null } as const;

describe("Gas City handlers with live-shaped payloads", () => {
  test("treats a mail-only partial as a small note, not a city-wide warning", async () => {
    const { handlers, context } = fixture();
    const snapshot = await handlers.getCityRigSnapshot(scope, context);
    expect(snapshot.partial).toBe(false);
    expect(snapshot.diagnostics).toEqual([]);
    expect(snapshot.notes).toEqual(["Mail count unavailable (Gas City was slow)."]);
    expect(snapshot.rigs[0]).toMatchObject({ name: "city" });

    const attention = await handlers.listAttention(scope, context);
    expect(attention.items.some((item) => item.code === "partial-status")).toBe(false);
    expect(attention.items).toContainEqual(
      expect.objectContaining({ code: "interaction-pending", resourceId: "gc-wisp-zupuqh5" }),
    );
  });

  test("still marks a city partial when a status source other than mail failed", async () => {
    const { context } = fixture();
    const handlersWithRigFailure = createGasCityHandlers(
      settingsHandle(GasCitySettingsSchema.parse({ mutationsEnabled: false })),
      {
        createClient: (requestSettings) =>
          new GasCityClient({
            endpointUrl: requestSettings.endpointUrl,
            allowRemoteEndpoint: requestSettings.allowRemoteEndpoint,
            fetch: (request) => {
              const path = new URL(String(request)).pathname;
              if (path === `/v0/city/${city}/status`) {
                return Promise.resolve(
                  jsonResponse({
                    ...statusWithMailPartial,
                    partial_errors: ["rig beta: store unreachable"],
                  }),
                );
              }
              return liveFetch()(request);
            },
          }),
        now,
      },
    );
    const snapshot = await handlersWithRigFailure.getCityRigSnapshot(scope, context);
    expect(snapshot.partial).toBe(true);
    expect(snapshot.notes).toEqual([]);
    expect(snapshot.diagnostics[0]?.message).toContain("rig beta: store unreachable");
    const attention = await handlersWithRigFailure.listAttention(scope, context);
    expect(attention.items.map((item) => item.code)).toContain("partial-status");
  });

  test("shows the control-dispatcher as a system session and resolves active work by title", async () => {
    const { handlers, context } = fixture();
    const list = await handlers.listSessions(scope, context);
    const dispatcher = list.items.find((item) => item.id === "gc-wisp-nz7pmdd");
    expect(dispatcher).toMatchObject({
      agentName: "core.control-dispatcher",
      provider: null,
      system: true,
      needsInput: false,
    });
    const reviewer = list.items.find((item) => item.id === "gc-wisp-zupuqh5");
    expect(reviewer).toMatchObject({
      agentName: "reviewer",
      provider: "pi",
      system: false,
      needsInput: true,
      activeBeadId: "gc-9ipsqx",
      activeWorkId: "gc-iml96y",
      activeWorkTitle: "Cold review of PR 325 (P1)",
    });
  });

  test("hides auto-created convoys by default, counts them, and shows progress from tracked beads", async () => {
    const { handlers, context } = fixture();
    const hidden = await handlers.listConvoys(scope, context);
    expect(hidden.hiddenPlumbing).toBe(2);
    expect(hidden.items.map((item) => item.id)).toEqual(["cty-release"]);
    expect(hidden.items[0]).toMatchObject({
      title: "Release gate for dashboard",
      totalWork: 2,
      closedWork: 1,
      plumbing: false,
      assignee: "reviewer",
    });

    const shown = await handlers.listConvoys({ ...scope, includePlumbing: true }, context);
    expect(shown.hiddenPlumbing).toBe(0);
    expect(shown.items).toHaveLength(3);
    const input = shown.items.find((item) => item.id === "gc-fkoru6");
    expect(input).toMatchObject({
      title: "Cold review of PR 325 (P1)",
      plumbing: true,
      totalWork: 1,
      closedWork: 0,
    });
    const sling = shown.items.find((item) => item.id === "cty-19i");
    expect(sling).toMatchObject({ plumbing: true, title: "Fix dashboard convoy rows" });
  });

  test("lists real work only, in-progress first, without sessions, mail or formula steps", async () => {
    const { handlers, context } = fixture();
    const work = await handlers.listWork(scope, context);
    expect(work.items.map(({ id, status }) => [id, status])).toEqual([
      ["moved", "in_progress"],
      ["doing", "in_progress"],
      ["next", "open"],
    ]);
    expect(work.truncated).toBe(false);
  });

  test("resolves bead detail with title, description, status, owner and tracked beads", async () => {
    const { handlers, context } = fixture();
    expect(
      await handlers.getWorkDetail({ cityName: city, id: "gc-iml96y" }, context),
    ).toMatchObject({
      id: "gc-iml96y",
      title: "Cold review of PR 325 (P1)",
      description: "Review the pull request and report blocking findings.",
      status: "open",
      owner: "reviewer",
    });
    expect(
      await handlers.getWorkDetail({ cityName: city, id: "cty-release" }, context),
    ).toMatchObject({
      title: "Release gate for dashboard",
      tracked: [
        { id: "cty-closed", title: "Write the migration", status: "closed" },
        { id: "cty-open", title: "Verify on the phone", status: "open" },
      ],
    });
  });

  test("accepts unknown fields a newer Gas City adds instead of failing the list", async () => {
    const settings = GasCitySettingsSchema.parse({ mutationsEnabled: false });
    const extra = {
      status: { ...statusWithMailPartial, future_status_field: { nested: true } },
      sessions: {
        ...sessions,
        items: sessions.items.map((item) => ({ ...item, future_session_field: "x" })),
      },
      convoys: {
        ...convoys,
        items: convoys.items.map((item) => ({ ...item, future_convoy_field: 1 })),
      },
      bead: { ...beadsById["gc-iml96y"], future_bead_field: ["a"] } as Record<string, unknown>,
    };
    const handlers = createGasCityHandlers(settingsHandle(settings), {
      createClient: (requestSettings) =>
        new GasCityClient({
          endpointUrl: requestSettings.endpointUrl,
          allowRemoteEndpoint: requestSettings.allowRemoteEndpoint,
          fetch: (request) => {
            const path = new URL(String(request)).pathname;
            if (path === `/v0/city/${city}/status`)
              return Promise.resolve(jsonResponse(extra.status));
            if (path === `/v0/city/${city}/sessions`)
              return Promise.resolve(jsonResponse(extra.sessions));
            if (path === `/v0/city/${city}/convoys`)
              return Promise.resolve(jsonResponse(extra.convoys));
            if (path === `/v0/city/${city}/bead/gc-iml96y`)
              return Promise.resolve(jsonResponse(extra.bead));
            return liveFetch()(request);
          },
        }),
      now,
    });
    const context = {
      paseo: { workspaces: { ref: () => ({ refresh: async () => ({}) }) } },
    } as unknown as PluginHandlerContext;
    await expect(handlers.getCityRigSnapshot(scope, context)).resolves.toMatchObject({
      partial: false,
    });
    await expect(handlers.listSessions(scope, context)).resolves.toMatchObject({ scope: "city" });
    await expect(handlers.listConvoys(scope, context)).resolves.toMatchObject({ scope: "city" });
    await expect(
      handlers.getWorkDetail({ cityName: city, id: "gc-iml96y" }, context),
    ).resolves.toMatchObject({ id: "gc-iml96y" });
  });

  test("keeps other attention sources when one source fails", async () => {
    const { handlers, context } = fixture({ failPath: `/v0/city/${city}/convoys` });
    const attention = await handlers.listAttention(scope, context);
    const unavailable = attention.items.find((item) => item.code === "source-unavailable");
    expect(unavailable).toMatchObject({ title: "Could not check convoys" });
    expect(attention.items.map((item) => item.code)).toContain("interaction-pending");
    expect(attention.truncated).toBe(true);
  });
});
