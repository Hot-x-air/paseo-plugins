import { describe, expect, test } from "vitest";
import {
  buildDashboardSections,
  cityQueryRoot,
  cityScreenParams,
  cityScreenTitle,
  convoyProgress,
  foldLabel,
  metaLine,
  parseCityParam,
  parseSlingArguments,
  presentSection,
  refreshPresentation,
  selectAvailableCity,
  sessionAccessibilityLabel,
  sessionActionsFor,
  sessionRole,
  supervisorHealth,
} from "../client/view-model";
import type { SupervisorDiscovery } from "../shared";
import {
  attentionFixture,
  convoysFixture,
  eventsFixture,
  sessionsFixture,
  supervisorDiscoveryFixture,
  workFixture,
} from "./fixtures";

describe("Gas City dashboard view model", () => {
  test("prioritizes operational rows and names their actual scopes", () => {
    const sections = buildDashboardSections({
      attention: {
        ...attentionFixture,
        items: [
          attentionFixture.items[0],
          { ...attentionFixture.items[0], id: "critical", severity: "critical" },
        ],
      },
      sessions: {
        ...sessionsFixture,
        items: [
          { ...sessionsFixture.items[0], id: "stopped", running: false },
          sessionsFixture.items[0],
        ],
      },
      convoys: {
        ...convoysFixture,
        items: [
          convoysFixture.items[0],
          { ...convoysFixture.items[0], id: "blocked", blocked: true },
        ],
      },
      work: workFixture,
      events: {
        ...eventsFixture,
        items: [eventsFixture.items[0], { ...eventsFixture.items[0], sequence: 43 }],
      },
    });

    expect(sections.map(({ title }) => title)).toEqual([
      "Attention · city + rig",
      "Sessions · mapped rig",
      "Work · mapped rig",
      "Convoys · mapped rig + unattributed",
      "Recent events · city-wide",
    ]);
    expect(sections[0]?.data[0]).toMatchObject({ kind: "attention", item: { id: "critical" } });
    expect(sections[1]?.data[0]).toMatchObject({ kind: "session", item: { running: true } });
    expect(sections[2]?.data[0]).toMatchObject({ kind: "work", item: { id: "al-123" } });
    expect(sections[3]?.data[0]).toMatchObject({ kind: "convoy", item: { id: "blocked" } });
    expect(sections[4]?.data[0]).toMatchObject({ kind: "event", item: { sequence: 43 } });
  });

  test("orders equal-state rows by recency and nullable priority", () => {
    const sections = buildDashboardSections({
      attention: {
        ...attentionFixture,
        items: [
          { ...attentionFixture.items[0], id: "older", observedAt: "invalid" },
          attentionFixture.items[0],
        ],
      },
      sessions: {
        ...sessionsFixture,
        items: [
          {
            ...sessionsFixture.items[0],
            id: "older",
            createdAt: "2026-09-10T06:00:00Z",
            lastActiveAt: null,
          },
          sessionsFixture.items[0],
        ],
      },
      convoys: {
        ...convoysFixture,
        items: [
          { ...convoysFixture.items[0], id: "unprioritized", priority: null },
          convoysFixture.items[0],
        ],
      },
      work: {
        ...workFixture,
        items: [
          { ...workFixture.items[0], id: "unprioritized", priority: null },
          workFixture.items[0],
        ],
      },
      events: eventsFixture,
    });

    expect(sections[0]?.data[0]).toMatchObject({
      kind: "attention",
      item: { id: "session:al-session-1:pending" },
    });
    expect(sections[1]?.data[0]).toMatchObject({ kind: "session", item: { id: "al-session-1" } });
    expect(sections[2]?.data[0]).toMatchObject({ kind: "work", item: { id: "al-123" } });
    expect(sections[3]?.data[0]).toMatchObject({ kind: "convoy", item: { id: "al-convoy-1" } });
  });

  test("keeps every empty operational lane explicit", () => {
    const sections = buildDashboardSections({
      attention: { scope: "city", items: [], truncated: false },
      sessions: { scope: "city", items: [], truncated: false },
      convoys: { scope: "city", items: [], hiddenPlumbing: 0, truncated: false },
      work: { scope: "city", items: [], truncated: false },
      events: { scope: "city", items: [], truncated: false },
    });

    expect(sections.map((section) => section.data[0])).toEqual([
      { kind: "empty", message: "No resources need attention." },
      { kind: "empty", message: "No sessions in this scope." },
      { kind: "empty", message: "No work in this scope." },
      { kind: "empty", message: "No convoys in this scope." },
      { kind: "empty", message: "No recent events." },
    ]);
  });

  test("surfaces loading, errors, refreshing, and retained stale data", () => {
    const section = buildDashboardSections({
      attention: attentionFixture,
      sessions: undefined,
      convoys: undefined,
      work: undefined,
      events: undefined,
    })[0];
    if (!section) throw new Error("Missing attention section");

    expect(
      presentSection(section, { hasData: false, isPending: true, isFetching: true, error: null })
        .data[0],
    ).toMatchObject({ kind: "status", tone: "loading" });
    expect(
      presentSection(section, {
        hasData: false,
        isPending: false,
        isFetching: false,
        error: new Error("offline"),
      }).data[0],
    ).toMatchObject({ kind: "status", tone: "error" });
    expect(
      presentSection(section, {
        hasData: true,
        isPending: false,
        isFetching: false,
        error: new Error("offline"),
      }).data[0],
    ).toEqual({
      kind: "status",
      tone: "stale",
      message: "Refresh failed. Showing stale data. offline",
    });
    expect(
      presentSection(section, { hasData: true, isPending: false, isFetching: true, error: null })
        .data[0],
    ).toMatchObject({ kind: "status", tone: "refreshing" });
  });

  test("presents aggregate refresh state without hiding failures", () => {
    expect(
      refreshPresentation({
        hasData: false,
        isPending: false,
        isFetching: false,
        error: new Error("offline"),
      }),
    ).toEqual({ state: "error", label: "Load failed (offline)" });
    expect(
      refreshPresentation({ hasData: true, isPending: false, isFetching: true, error: null }),
    ).toEqual({ state: "refreshing", label: "Refreshing stale data" });
    expect(
      refreshPresentation({
        hasData: true,
        isPending: false,
        isFetching: false,
        error: new Error("offline"),
      }),
    ).toEqual({ state: "stale", label: "Refresh failed (offline) · showing stale data" });
    expect(
      refreshPresentation({
        hasData: true,
        isPending: false,
        isFetching: false,
        error: new Error("Gas City request timed out."),
        failedPart: "sessions",
      }).label,
    ).toBe("Refresh failed (sessions: Gas City request timed out) · showing stale data");
    expect(
      refreshPresentation({
        hasData: true,
        isPending: false,
        isFetching: false,
        error: null,
        refreshedAt: "invalid",
      }),
    ).toEqual({ state: "ready", label: "Live data ready" });
  });

  test("parses sling arguments without constraining generic role names", () => {
    expect(parseSlingArguments("gc-42 city/reviewer")).toEqual({
      beadId: "gc-42",
      agent: "city/reviewer",
    });
    expect(parseSlingArguments("gc-42 'review role'")).toEqual({
      beadId: "gc-42",
      agent: "review role",
    });
    expect(parseSlingArguments("gc-42 review\\ role")).toEqual({
      beadId: "gc-42",
      agent: "review role",
    });
    expect(parseSlingArguments("gc-42 one two")).toBeNull();
    expect(parseSlingArguments("gc-42 'unterminated")).toBeNull();
  });

  test("derives capability-aware actions and immediately valid city selection", () => {
    expect(sessionActionsFor(sessionsFixture.items[0])).toEqual([
      "message",
      "submit",
      "stop",
      "suspend",
      "close",
      "kill",
    ]);
    expect(
      sessionActionsFor({ ...sessionsFixture.items[0], running: false, submissionKinds: [] }),
    ).toEqual(["wake", "close"]);
    expect(
      sessionActionsFor({ ...sessionsFixture.items[0], state: "closed", running: false }),
    ).toEqual([]);
    expect(selectAvailableCity("removed", [{ name: "alpha" }, { name: "beta" }])).toBe("alpha");
    expect(selectAvailableCity("beta", [{ name: "alpha" }, { name: "beta" }])).toBe("beta");
    expect(cityQueryRoot("host-1", "http://127.0.0.1:8372", "alpha", null)).toEqual([
      "gas-city",
      "host-1",
      "http://127.0.0.1:8372",
      "alpha",
      "all-rigs",
    ]);
  });

  test("builds concise accessible session and convoy descriptions", () => {
    expect(sessionAccessibilityLabel(sessionsFixture.items[0])).toBe(
      "reviewer-1. alpha/reviewer. running. Working on Ship the review API. Rig alpha. Provider codex.",
    );
    expect(convoyProgress(convoysFixture.items[0])).toBe("2/4 done");
    expect(convoyProgress({ ...convoysFixture.items[0], totalWork: null })).toBeNull();
    expect(convoyProgress({ ...convoysFixture.items[0], totalWork: 0, closedWork: 0 })).toBeNull();
  });

  test("leaves empty row fields out instead of printing placeholders", () => {
    expect(metaLine(null, "open", undefined, false, "", "reviewer-1")).toBe("open · reviewer-1");
    expect(metaLine(null, undefined)).toBe("");
    const system = {
      ...sessionsFixture.items[0],
      provider: null,
      system: true,
      agentName: "core.control-dispatcher",
      role: "core.control-dispatcher",
    };
    expect(sessionRole(system)).toBe("system");
    expect(sessionAccessibilityLabel(system)).not.toContain("Provider");
    expect(sessionRole({ ...sessionsFixture.items[0], role: "reviewer-1" })).toBeNull();
  });

  test("puts sessions needing input or stuck first, and in-progress work before open work", () => {
    const base = sessionsFixture.items[0];
    const sections = buildDashboardSections({
      attention: undefined,
      sessions: {
        ...sessionsFixture,
        items: [
          { ...base, id: "idle", running: false, state: "asleep" },
          { ...base, id: "starting", running: false, state: "start-pending" },
          { ...base, id: "running" },
          { ...base, id: "stuck", state: "stuck" },
          { ...base, id: "asking", needsInput: true },
        ],
      },
      work: {
        ...workFixture,
        items: [
          { ...workFixture.items[0], id: "open-p0", status: "open", priority: 0 },
          { ...workFixture.items[0], id: "doing-p3", status: "in_progress", priority: 3 },
        ],
      },
      convoys: undefined,
      events: undefined,
    });
    expect(sections[1]?.data.map((row) => row.kind === "session" && row.item.id)).toEqual([
      "asking",
      "stuck",
      "running",
      "idle",
      "starting",
    ]);
    expect(sections[2]?.data.map((row) => row.kind === "work" && row.item.id)).toEqual([
      "doing-p3",
      "open-p0",
    ]);
  });

  test("folds auto-created convoys into one toggle row", () => {
    const real = convoysFixture.items[0];
    const hidden = buildDashboardSections({
      attention: undefined,
      sessions: undefined,
      work: undefined,
      convoys: { ...convoysFixture, items: [real], hiddenPlumbing: 482 },
      events: undefined,
    })[3];
    expect(hidden?.data[0]).toEqual({ kind: "fold", hidden: 482, showing: false });
    expect(hidden?.data[1]).toMatchObject({ kind: "convoy", item: { id: "al-convoy-1" } });
    expect(foldLabel({ hidden: 482, showing: false })).toBe(
      "482 auto-created convoys hidden · Show all",
    );

    const onlyPlumbing = buildDashboardSections({
      attention: undefined,
      sessions: undefined,
      work: undefined,
      convoys: { ...convoysFixture, items: [], hiddenPlumbing: 3 },
      events: undefined,
    })[3];
    expect(onlyPlumbing?.data).toEqual([{ kind: "fold", hidden: 3, showing: false }]);

    const shown = buildDashboardSections({
      attention: undefined,
      sessions: undefined,
      work: undefined,
      convoys: {
        ...convoysFixture,
        items: [real, { ...real, id: "input", plumbing: true }],
        hiddenPlumbing: 0,
      },
      events: undefined,
      showPlumbing: true,
    })[3];
    expect(shown?.data[0]).toEqual({ kind: "fold", hidden: 1, showing: true });
    expect(foldLabel({ hidden: 1, showing: true })).toBe("Showing 1 auto-created convoy · Hide");
  });
});

describe("Gas City sidebar health and screens", () => {
  const available = supervisorDiscoveryFixture;
  const down = {
    ...available,
    state: "unreachable",
    supervisor: null,
    cities: [],
    diagnostics: [{ code: "unreachable", message: "connection refused", retryable: true }],
  } satisfies SupervisorDiscovery;

  test("reports healthy only for an available supervisor without diagnostics", () => {
    expect(supervisorHealth({ data: available, error: null, pending: false })).toMatchObject({
      tone: "healthy",
      badge: "1/1",
    });
    expect(
      supervisorHealth({
        data: { ...available, diagnostics: down.diagnostics },
        error: null,
        pending: false,
      }).tone,
    ).toBe("warning");
  });

  test("never reports healthy for unreachable, unconfigured, errored, or missing data", () => {
    expect(supervisorHealth({ data: down, error: null, pending: false })).toMatchObject({
      tone: "unavailable",
      badge: "offline",
      summary: "connection refused",
    });
    expect(
      supervisorHealth({
        data: { ...down, state: "not-configured", diagnostics: [] },
        error: null,
        pending: false,
      }).tone,
    ).toBe("unconfigured");
    expect(
      supervisorHealth({ data: undefined, error: new Error("rpc failed"), pending: false }),
    ).toMatchObject({ tone: "unavailable", summary: "rpc failed" });
    expect(supervisorHealth({ data: undefined, error: null, pending: true }).tone).toBe("loading");
    expect(supervisorHealth({ data: undefined, error: null, pending: false }).tone).toBe(
      "unavailable",
    );
    expect(
      supervisorHealth({
        data: { ...available, supervisor: null },
        error: null,
        pending: false,
      }).tone,
    ).toBe("unavailable");
  });

  test("a failed refresh outranks cached success", () => {
    expect(
      supervisorHealth({ data: available, error: new Error("refresh failed"), pending: false }),
    ).toMatchObject({ tone: "unavailable", badge: "error", summary: "refresh failed" });
  });

  test("counts running cities from discovery", () => {
    const data = {
      ...available,
      supervisor: { ...available.supervisor, cityCount: 3, runningCityCount: 2 },
    };
    expect(supervisorHealth({ data, error: null, pending: false })).toMatchObject({
      badge: "2/3",
      summary: "2 of 3 cities running.",
    });
  });

  test("parses the city param and derives the screen title", () => {
    expect(parseCityParam(cityScreenParams("alpha"))).toBe("alpha");
    expect(parseCityParam({})).toBeNull();
    expect(parseCityParam({ city: "  " })).toBeNull();
    expect(cityScreenTitle({ city: "alpha" })).toBe("alpha · Gas City");
    expect(cityScreenTitle({})).toBe("Gas City");
  });
});
