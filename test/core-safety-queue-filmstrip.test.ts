import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePluginOptions } from "../src/options.ts";
import {
  assertAgentDeviceAllowed,
  evaluateDevicePolicy,
  matchGlob,
} from "../src/config/safety.ts";
import { OperationQueue, type BusyState } from "../src/core/operation-queue.ts";
import {
  FILMSTRIP_DEFAULT_MAX_ENTRIES,
  FilmstripStore,
  TOUCH_TRAIL_MAX_ENTRIES,
  TOUCH_TRAIL_TTL_MS,
  TouchTrailTracker,
} from "../src/core/filmstrip.ts";
import { CrashWatchdog } from "../src/core/crash-watchdog.ts";
import { AndroidPanelError } from "../src/util/errors.ts";
import type { CrashReport, FilmstripEntry } from "../src/types.ts";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------------------------------------------------------------------------
// Safety: matchGlob / evaluateDevicePolicy / assertAgentDeviceAllowed
// ---------------------------------------------------------------------------

describe("matchGlob", () => {
  it("matches literals case-insensitively", () => {
    expect(matchGlob("Pixel_8", "pixel_8")).toBe(true);
    expect(matchGlob("PIXEL_8", "Pixel_8")).toBe(true);
    expect(matchGlob("Pixel_8", "Pixel_8_API_35")).toBe(false);
    expect(matchGlob("", "")).toBe(true);
    expect(matchGlob("", "x")).toBe(false);
  });

  it("supports * and ? wildcards", () => {
    expect(matchGlob("*", "")).toBe(true);
    expect(matchGlob("*", "anything at all")).toBe(true);
    expect(matchGlob("pixel*", "Pixel_8_API_35")).toBe(true);
    expect(matchGlob("pixel_8_api_35", "pixel_8_api_35")).toBe(true);
    expect(matchGlob("emulator-????", "emulator-5554")).toBe(true);
    expect(matchGlob("emulator-????", "emulator-555")).toBe(false);
    expect(matchGlob("emulator-????", "emulator-55545")).toBe(false);
    expect(matchGlob("192.0.2.*", "192.0.2.10:5555")).toBe(true);
    expect(matchGlob("?*?", "ab")).toBe(true);
    expect(matchGlob("?*?", "a")).toBe(false);
    expect(matchGlob("a*b*c", "aXXbYYc")).toBe(true);
    expect(matchGlob("a*b*c", "aXXbYY")).toBe(false);
    expect(matchGlob("*_API_*", "Pixel_8_API_35")).toBe(true);
  });

  it("stays fast on adversarial patterns without catastrophic backtracking", () => {
    const started = Date.now();
    expect(matchGlob("a*a*a*a*a*a*b", "a".repeat(500))).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("evaluateDevicePolicy", () => {
  it("hard-blocks protected serials and never allows them", () => {
    const opts = resolvePluginOptions({ protectedSerials: ["PROTECTED-*", "emulator-5554"] });
    const res = evaluateDevicePolicy({ serial: "PROTECTED-123" }, opts);
    expect(res.protected).toBe(true);
    expect(res.agentPolicy).toBe("blocked");
    expect(res.reason).toContain("PROTECTED-123");
    expect(res.reason).toContain("PROTECTED-*");

    const emu = evaluateDevicePolicy({ serial: "emulator-5554" }, opts);
    expect(emu).toMatchObject({ protected: true, agentPolicy: "blocked" });

    expect(evaluateDevicePolicy({ serial: "SER123456" }, opts)).toEqual({
      protected: false,
      agentPolicy: "allowed",
    });
  });

  it("gives allowedSerials precedence over model/AVD protection but not over protectedSerials", () => {
    const opts = resolvePluginOptions({
      allowedSerials: ["SER123456"],
      protectedSerials: ["PROTECTED-*"],
      protectedModels: ["Pixel 8"],
    });

    expect(evaluateDevicePolicy({ serial: "PROTECTED-1" }, opts)).toMatchObject({
      protected: true,
      agentPolicy: "blocked",
    });

    expect(
      evaluateDevicePolicy({ serial: "SER123456", model: "Pixel 8", manufacturer: "Google" }, opts),
    ).toEqual({ protected: false, agentPolicy: "allowed" });

    const blocked = evaluateDevicePolicy({ serial: "OTHER999", model: "Generic" }, opts);
    expect(blocked.protected).toBe(false);
    expect(blocked.agentPolicy).toBe("blocked");
    expect(blocked.reason).toContain("allowedSerials");
  });

  it("marks devices matching protectedModels (model, manufacturer or combined) as protected", () => {
    const opts = resolvePluginOptions({
      protectedModels: ["Pixel 8*", "Google", "Samsung Galaxy *"],
    });

    const byModel = evaluateDevicePolicy({ serial: "S1", model: "Pixel 8 Pro" }, opts);
    expect(byModel.protected).toBe(true);
    expect(byModel.agentPolicy).toBe("protected");
    expect(byModel.reason).toContain("protected model pattern");

    expect(
      evaluateDevicePolicy({ serial: "S1", model: "Generic", manufacturer: "Google" }, opts),
    ).toMatchObject({ protected: true, agentPolicy: "protected" });

    expect(
      evaluateDevicePolicy({ serial: "S1", model: "Galaxy S24", manufacturer: "Samsung" }, opts),
    ).toMatchObject({ protected: true, agentPolicy: "protected" });

    expect(
      evaluateDevicePolicy({ serial: "S1", model: "Generic", manufacturer: "Acme" }, opts),
    ).toEqual({ protected: false, agentPolicy: "allowed" });
  });

  it("marks AVDs matching protectedAvds as protected", () => {
    const opts = resolvePluginOptions({ protectedAvds: ["Pixel_*"] });

    const res = evaluateDevicePolicy(
      { serial: "emulator-5554", avdName: "Pixel_8_API_35" },
      opts,
    );
    expect(res.protected).toBe(true);
    expect(res.agentPolicy).toBe("protected");
    expect(res.reason).toContain("Pixel_8_API_35");

    expect(
      evaluateDevicePolicy({ serial: "emulator-5556", avdName: "Tablet_API_35" }, opts),
    ).toEqual({ protected: false, agentPolicy: "allowed" });
    expect(evaluateDevicePolicy({ serial: "emulator-5556" }, opts)).toEqual({
      protected: false,
      agentPolicy: "allowed",
    });
  });

  it("checks protectedModels before protectedAvds", () => {
    const opts = resolvePluginOptions({
      protectedModels: ["Pixel*"],
      protectedAvds: ["Pixel_*"],
    });
    const res = evaluateDevicePolicy(
      { serial: "emulator-5554", model: "Pixel 8", avdName: "Pixel_8_API_35" },
      opts,
    );
    expect(res).toMatchObject({ protected: true, agentPolicy: "protected" });
    expect(res.reason).toContain("protected model pattern");
  });

  it("allows devices by default when no patterns are configured", () => {
    const opts = resolvePluginOptions({});
    expect(
      evaluateDevicePolicy(
        { serial: "SER123456", model: "Pixel 8", manufacturer: "Google", avdName: "Pixel_8_API_35" },
        opts,
      ),
    ).toEqual({ protected: false, agentPolicy: "allowed" });
  });
});

describe("assertAgentDeviceAllowed", () => {
  const blocked = { serial: "PROTECTED-1", protected: true, agentPolicy: "blocked" as const };
  const protectedDevice = {
    serial: "emulator-5554",
    protected: true,
    agentPolicy: "protected" as const,
  };
  const allowed = { serial: "SER123456", protected: false, agentPolicy: "allowed" as const };

  it("never throws for read-only actions", () => {
    const opts = resolvePluginOptions({});
    expect(() => assertAgentDeviceAllowed(blocked, opts, false)).not.toThrow();
    expect(() => assertAgentDeviceAllowed(protectedDevice, opts, false)).not.toThrow();
    expect(() => assertAgentDeviceAllowed(allowed, opts, false)).not.toThrow();
  });

  it("throws DEVICE_BLOCKED for blocked devices and cannot be overridden", () => {
    for (const opts of [resolvePluginOptions({}), resolvePluginOptions({ allowProtectedAgent: true })]) {
      let caught: unknown;
      try {
        assertAgentDeviceAllowed(blocked, opts, true);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AndroidPanelError);
      const err = caught as AndroidPanelError;
      expect(err.code).toBe("DEVICE_BLOCKED");
      expect(err.message).toContain("PROTECTED-1");
      expect(err.details).toEqual({ serial: "PROTECTED-1", agentPolicy: "blocked" });
    }
  });

  it("throws DEVICE_PROTECTED for protected devices unless allowProtectedAgent is set", () => {
    const strict = resolvePluginOptions({});
    expect(() => assertAgentDeviceAllowed(protectedDevice, strict, true)).toThrowError(
      expect.objectContaining({
        code: "DEVICE_PROTECTED",
        details: { serial: "emulator-5554", agentPolicy: "protected" },
      }),
    );

    const permissive = resolvePluginOptions({ allowProtectedAgent: true });
    expect(() => assertAgentDeviceAllowed(protectedDevice, permissive, true)).not.toThrow();

    // `protected: true` with an "allowed" policy is still gated unless overridden.
    const flagged = { serial: "FLAG1", protected: true, agentPolicy: "allowed" as const };
    expect(() => assertAgentDeviceAllowed(flagged, strict, true)).toThrowError(
      expect.objectContaining({ code: "DEVICE_PROTECTED" }),
    );
    expect(() => assertAgentDeviceAllowed(flagged, permissive, true)).not.toThrow();
  });

  it("allows mutating actions for allowed devices", () => {
    const opts = resolvePluginOptions({});
    expect(() => assertAgentDeviceAllowed(allowed, opts, true)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// OperationQueue
// ---------------------------------------------------------------------------

describe("OperationQueue", () => {
  it("runs operations per device in strict FIFO order and reports busy transitions", async () => {
    const events: Array<{ deviceId: string; sessionID: string; busy: BusyState | null }> = [];
    const queue = new OperationQueue({
      onBusyChange: (deviceId, sessionID, busy) => {
        events.push({ deviceId, sessionID, busy });
      },
    });
    const order: string[] = [];
    const gate1 = deferred<string>();
    const gate2 = deferred<string>();
    const gate3 = deferred<string>();

    const p1 = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "op1",
      run: async () => {
        order.push("start1");
        const value = await gate1.promise;
        order.push("end1");
        return value;
      },
    });
    const p2 = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "op2",
      run: async () => {
        order.push("start2");
        const value = await gate2.promise;
        order.push("end2");
        return value;
      },
    });
    const p3 = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "op3",
      run: async () => {
        order.push("start3");
        const value = await gate3.promise;
        order.push("end3");
        return value;
      },
    });

    expect(order).toEqual(["start1"]);
    expect(queue.getDepth("dev1")).toBe(3);
    expect(queue.getDepth("unknown")).toBe(0);
    expect(queue.getBusy("unknown")).toBeNull();
    const busy1 = queue.getBusy("dev1");
    expect(busy1).toMatchObject({ actor: "agent", action: "op1" });
    expect(typeof busy1!.opId).toBe("string");
    expect(typeof busy1!.since).toBe("number");

    gate1.resolve("one");
    await expect(p1).resolves.toBe("one");
    await tick();
    expect(order).toEqual(["start1", "end1", "start2"]);
    expect(queue.getBusy("dev1")).toMatchObject({ action: "op2", actor: "agent" });

    gate2.resolve("two");
    await expect(p2).resolves.toBe("two");
    await tick();
    expect(order).toEqual(["start1", "end1", "start2", "end2", "start3"]);

    gate3.resolve("three");
    await expect(p3).resolves.toBe("three");
    await tick();
    expect(order).toEqual([
      "start1",
      "end1",
      "start2",
      "end2",
      "start3",
      "end3",
    ]);
    expect(queue.getBusy("dev1")).toBeNull();
    expect(queue.getDepth("dev1")).toBe(0);

    expect(events.map((e) => e.busy?.action ?? null)).toEqual([
      "op1",
      null,
      "op2",
      null,
      "op3",
      null,
    ]);
    expect(events.every((e) => e.deviceId === "dev1" && e.sessionID === "s1")).toBe(true);
  });

  it("isolates devices from each other and runs them concurrently", async () => {
    const queue = new OperationQueue();
    const gateA = deferred<string>();
    const gateB = deferred<string>();
    const pA = queue.enqueue({
      deviceId: "devA",
      sessionID: "s1",
      actor: "agent",
      action: "a",
      run: async () => await gateA.promise,
    });
    const pB = queue.enqueue({
      deviceId: "devB",
      sessionID: "s1",
      actor: "agent",
      action: "b",
      run: async () => await gateB.promise,
    });
    expect(queue.getBusy("devA")?.action).toBe("a");
    expect(queue.getBusy("devB")?.action).toBe("b");
    gateB.resolve("B");
    gateA.resolve("A");
    await expect(pA).resolves.toBe("A");
    await expect(pB).resolves.toBe("B");
    expect(queue.getBusy("devA")).toBeNull();
    expect(queue.getBusy("devB")).toBeNull();
  });

  it("rejects humans with DEVICE_BUSY while an agent op is running or queued", async () => {
    const queue = new OperationQueue();
    const gate = deferred<void>();
    const agentOp = queue.enqueue({
      deviceId: "dev1",
      sessionID: "agent-session",
      actor: "agent",
      action: "tap",
      run: async () => {
        await gate.promise;
        return "agent-done";
      },
    });
    await tick();

    await expect(
      queue.enqueue({
        deviceId: "dev1",
        sessionID: "human-session",
        actor: "human",
        action: "screenshot",
        run: async () => "human",
      }),
    ).rejects.toMatchObject({
      code: "DEVICE_BUSY",
      details: { deviceId: "dev1", action: "screenshot" },
    });

    // Humans on other devices are unaffected.
    await expect(
      queue.enqueue({
        deviceId: "dev2",
        sessionID: "human-session",
        actor: "human",
        action: "screenshot",
        run: async () => "human-ok",
      }),
    ).resolves.toBe("human-ok");

    gate.resolve();
    await expect(agentOp).resolves.toBe("agent-done");

    // Once the agent op finishes, humans are accepted again.
    await expect(
      queue.enqueue({
        deviceId: "dev1",
        sessionID: "human-session",
        actor: "human",
        action: "tap",
        run: async () => "human-after",
      }),
    ).resolves.toBe("human-after");
  });

  it("rejects humans with DEVICE_BUSY when an agent op is only queued behind a human", async () => {
    const queue = new OperationQueue();
    const humanGate = deferred<void>();
    const agentGate = deferred<void>();
    const human1 = queue.enqueue({
      deviceId: "dev1",
      sessionID: "h1",
      actor: "human",
      action: "h1",
      run: async () => {
        await humanGate.promise;
        return "h1";
      },
    });
    await tick();
    const agent = queue.enqueue({
      deviceId: "dev1",
      sessionID: "a1",
      actor: "agent",
      action: "a1",
      run: async () => {
        await agentGate.promise;
        return "a1";
      },
    });

    await expect(
      queue.enqueue({
        deviceId: "dev1",
        sessionID: "h2",
        actor: "human",
        action: "h2",
        run: async () => "h2",
      }),
    ).rejects.toMatchObject({ code: "DEVICE_BUSY" });

    humanGate.resolve();
    await expect(human1).resolves.toBe("h1");
    await tick();
    expect(queue.getBusy("dev1")?.action).toBe("a1");
    agentGate.resolve();
    await expect(agent).resolves.toBe("a1");
  });

  it("rejects pre-aborted enqueues without running them", async () => {
    const queue = new OperationQueue();
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await expect(
      queue.enqueue({
        deviceId: "dev1",
        sessionID: "s1",
        actor: "agent",
        action: "cancelled-before-start",
        signal: controller.signal,
        run: async () => {
          ran = true;
          return "nope";
        },
      }),
    ).rejects.toMatchObject({ code: "OPERATION_CANCELLED", mayHaveExecuted: false });
    expect(ran).toBe(false);
    expect(queue.getBusy("dev1")).toBeNull();
  });

  it("marks mayHaveExecuted: false when a queued op is cancelled and true after markDispatched", async () => {
    const queue = new OperationQueue();
    const gate = deferred<void>();
    const running = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "first",
      run: async () => {
        await gate.promise;
        return "first";
      },
    });
    await tick();

    const controller = new AbortController();
    const queued = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s2",
      actor: "agent",
      action: "second",
      signal: controller.signal,
      run: async () => "second",
    });
    controller.abort("user cancelled");
    await expect(queued).rejects.toMatchObject({
      code: "OPERATION_CANCELLED",
      mayHaveExecuted: false,
    });
    expect(queue.getDepth("dev1")).toBe(1);

    gate.resolve();
    await expect(running).resolves.toBe("first");
    await tick();

    const runController = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const dispatched = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "mutate",
      signal: runController.signal,
      run: async (signal, markDispatched) => {
        observedSignal = signal;
        markDispatched();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("inner abort")), { once: true });
        });
      },
    });
    await tick();
    runController.abort(new Error("stop now"));
    await expect(dispatched).rejects.toMatchObject({
      code: "OPERATION_CANCELLED",
      mayHaveExecuted: true,
    });
    expect(observedSignal?.aborted).toBe(true);
    expect(queue.getBusy("dev1")).toBeNull();
  });

  it("times out running operations, reflects markDispatched and advances the queue", async () => {
    const queue = new OperationQueue();
    const slow = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "slow",
      timeoutMs: 25,
      run: async (_signal, markDispatched) => {
        markDispatched();
        return new Promise(() => {});
      },
    });
    const next = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "next",
      run: async () => "next-ok",
    });

    await expect(slow).rejects.toMatchObject({
      code: "OPERATION_TIMEOUT",
      mayHaveExecuted: true,
    });
    await expect(next).resolves.toBe("next-ok");
    await tick();
    expect(queue.getBusy("dev1")).toBeNull();
    expect(queue.getDepth("dev1")).toBe(0);

    const undispatched = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "queued-timeout",
      timeoutMs: 20,
      run: async () => new Promise(() => {}),
    });
    await expect(undispatched).rejects.toMatchObject({
      code: "OPERATION_TIMEOUT",
      mayHaveExecuted: false,
    });
  });

  it("cancels queued and running entries for a session without touching other sessions", async () => {
    const queue = new OperationQueue();
    const gate = deferred<void>();
    const aRunning = queue.enqueue({
      deviceId: "dev1",
      sessionID: "session-a",
      actor: "agent",
      action: "a-run",
      run: async (_signal, markDispatched) => {
        markDispatched();
        await gate.promise;
        return "a-run";
      },
    });
    await tick();
    const bQueued = queue.enqueue({
      deviceId: "dev1",
      sessionID: "session-b",
      actor: "agent",
      action: "b-wait",
      run: async () => "b-ok",
    });
    const aQueued = queue.enqueue({
      deviceId: "dev1",
      sessionID: "session-a",
      actor: "agent",
      action: "a-wait",
      run: async () => "a-ok",
    });

    queue.cancelSession("session-a", "revoked");
    await expect(aRunning).rejects.toMatchObject({
      code: "OPERATION_CANCELLED",
      mayHaveExecuted: true,
    });
    await expect(aQueued).rejects.toMatchObject({
      code: "OPERATION_CANCELLED",
      mayHaveExecuted: false,
    });
    await expect(bQueued).resolves.toBe("b-ok");
    await tick();
    expect(queue.getBusy("dev1")).toBeNull();

    // Unknown sessions are a no-op.
    expect(() => queue.cancelSession("does-not-exist")).not.toThrow();
  });

  it("cancels all work on a device and leaves other devices running", async () => {
    const queue = new OperationQueue();
    const gate = deferred<void>();
    const otherGate = deferred<string>();
    const running = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s1",
      actor: "agent",
      action: "run",
      run: async (_signal, markDispatched) => {
        markDispatched();
        await gate.promise;
        return "run";
      },
    });
    const waiting = queue.enqueue({
      deviceId: "dev1",
      sessionID: "s2",
      actor: "agent",
      action: "wait",
      run: async () => "wait",
    });
    const other = queue.enqueue({
      deviceId: "dev2",
      sessionID: "s3",
      actor: "agent",
      action: "other",
      run: async () => await otherGate.promise,
    });
    await tick();

    queue.cancelDevice("dev1", "device removed");
    await expect(running).rejects.toMatchObject({
      code: "OPERATION_CANCELLED",
      mayHaveExecuted: true,
    });
    await expect(waiting).rejects.toMatchObject({
      code: "OPERATION_CANCELLED",
      mayHaveExecuted: false,
    });
    expect(queue.getBusy("dev1")).toBeNull();
    expect(queue.getDepth("dev1")).toBe(0);
    expect(queue.getBusy("dev2")?.action).toBe("other");

    otherGate.resolve("other-ok");
    await expect(other).resolves.toBe("other-ok");
    expect(() => queue.cancelDevice("unknown-device")).not.toThrow();
  });

  it("keeps making progress when busy listeners throw", async () => {
    const queue = new OperationQueue({
      onBusyChange: () => {
        throw new Error("listener exploded");
      },
    });
    await expect(
      queue.enqueue({
        deviceId: "dev1",
        sessionID: "s1",
        actor: "agent",
        action: "tap",
        run: async () => 42,
      }),
    ).resolves.toBe(42);
    expect(queue.getBusy("dev1")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// FilmstripStore
// ---------------------------------------------------------------------------

function makeFilmstripEntry(
  sessionID: string,
  label: string,
  overrides: Partial<Omit<FilmstripEntry, "id">> = {},
): Omit<FilmstripEntry, "id"> {
  return {
    sessionID,
    deviceId: "server:host:SER123456",
    action: "tap",
    label,
    actor: "agent",
    capturedAt: 1_700_000_000_000,
    mime: "image/png",
    dataBase64: Buffer.from(`img:${label}`, "utf8").toString("base64"),
    width: 108,
    height: 240,
    ...overrides,
  };
}

describe("FilmstripStore", () => {
  it("caps each session ring buffer at the default max and evicts the oldest", () => {
    expect(FILMSTRIP_DEFAULT_MAX_ENTRIES).toBe(12);
    const store = new FilmstripStore();
    const stored: FilmstripEntry[] = [];
    for (let i = 0; i < 15; i += 1) {
      stored.push(store.record(makeFilmstripEntry("s1", `e${i}`)));
    }
    const listed = store.list("s1");
    expect(listed).toHaveLength(12);
    expect(listed.map((e) => e.label)).toEqual([
      "e3",
      "e4",
      "e5",
      "e6",
      "e7",
      "e8",
      "e9",
      "e10",
      "e11",
      "e12",
      "e13",
      "e14",
    ]);
    expect(listed[0].id).toBe(stored[3].id);
    expect(listed[11].id).toBe(stored[14].id);
    expect(new Set(listed.map((e) => e.id)).size).toBe(12);
    for (const entry of listed) expect(entry.id.startsWith("film_")).toBe(true);
    expect(store.count("s1")).toBe(12);
  });

  it("supports numeric and object maxEntries constructor forms and per-session isolation", () => {
    const minCap = new FilmstripStore(0);
    expect(minCap.record(makeFilmstripEntry("s1", "only")).id).toMatch(/^film_/);
    expect(minCap.count("s1")).toBe(1);
    expect(minCap.list("s1").map((e) => e.label)).toEqual(["only"]);

    const cap3 = new FilmstripStore(3);
    for (let i = 0; i < 5; i += 1) cap3.record(makeFilmstripEntry("s1", `e${i}`));
    expect(cap3.list("s1").map((e) => e.label)).toEqual(["e2", "e3", "e4"]);

    const direct = new FilmstripStore({ maxEntries: 2 });
    for (let i = 0; i < 3; i += 1) direct.record(makeFilmstripEntry("s1", `d${i}`));
    expect(direct.list("s1").map((e) => e.label)).toEqual(["d1", "d2"]);

    const nested = new FilmstripStore({ maxEntries: 5, filmstrip: { maxEntries: 2 } });
    for (let i = 0; i < 4; i += 1) nested.record(makeFilmstripEntry("s1", `n${i}`));
    expect(nested.list("s1").map((e) => e.label)).toEqual(["n2", "n3"]);

    const isolated = new FilmstripStore(2);
    isolated.record(makeFilmstripEntry("s1", "a"));
    isolated.record(makeFilmstripEntry("s2", "b"));
    isolated.record(makeFilmstripEntry("s1", "c"));
    expect(isolated.list("s1").map((e) => e.label)).toEqual(["a", "c"]);
    expect(isolated.list("s2").map((e) => e.label)).toEqual(["b"]);
    expect(isolated.list("missing")).toEqual([]);
  });

  it("omits image data by default and includes it only when requested", () => {
    const store = new FilmstripStore();
    const recorded = store.record(makeFilmstripEntry("s1", "first"));

    const meta = store.list("s1");
    expect(meta).toHaveLength(1);
    expect("dataBase64" in meta[0]).toBe(false);
    expect(meta[0]).toMatchObject({
      id: recorded.id,
      sessionID: "s1",
      deviceId: "server:host:SER123456",
      action: "tap",
      label: "first",
      actor: "agent",
      mime: "image/png",
      width: 108,
      height: 240,
    });

    const metaExplicit = store.list("s1", { includeData: false });
    expect("dataBase64" in metaExplicit[0]).toBe(false);

    const full = store.list("s1", { includeData: true });
    expect(full).toHaveLength(1);
    expect(full[0].dataBase64).toBe(recorded.dataBase64);

    // Returned objects are copies, not internal references.
    full[0].label = "mutated";
    metaExplicit[0].label = "mutated-too";
    expect(store.get("s1", recorded.id)?.label).toBe("first");
  });

  it("gets entries by id and clears sessions", () => {
    const store = new FilmstripStore();
    const first = store.record(makeFilmstripEntry("s1", "first"));
    const other = store.record(makeFilmstripEntry("s2", "other"));

    expect(store.get("s1", first.id)).toEqual(first);
    expect(store.get("s1", "film_missing")).toBeUndefined();
    expect(store.get("s2", first.id)).toBeUndefined();
    expect(store.get("missing", first.id)).toBeUndefined();

    store.clear("s1");
    expect(store.list("s1")).toEqual([]);
    expect(store.count("s1")).toBe(0);
    expect(store.get("s1", first.id)).toBeUndefined();
    expect(store.get("s2", other.id)).toEqual(other);
    expect(() => store.clear("never-existed")).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// TouchTrailTracker
// ---------------------------------------------------------------------------

describe("TouchTrailTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("records events with ids and timestamps and lists them per session", () => {
    expect(TOUCH_TRAIL_MAX_ENTRIES).toBe(20);
    expect(TOUCH_TRAIL_TTL_MS).toBe(10_000);
    const tracker = new TouchTrailTracker();
    const ev = tracker.record({
      sessionID: "s1",
      deviceId: "dev1",
      kind: "tap",
      actor: "agent",
      nx: 0.5,
      ny: 0.25,
      label: "Continue",
    });
    expect(ev.id).toMatch(/^touch_/);
    expect(ev.at).toBe(Date.now());
    expect(ev).toMatchObject({
      sessionID: "s1",
      deviceId: "dev1",
      kind: "tap",
      actor: "agent",
      nx: 0.5,
      ny: 0.25,
      label: "Continue",
    });
    expect(tracker.recent("s1")).toEqual([ev]);
    expect(tracker.recent("other")).toEqual([]);
  });

  it("prunes events older than the TTL", () => {
    const tracker = new TouchTrailTracker();
    const first = tracker.record({
      sessionID: "s1",
      deviceId: "dev1",
      kind: "tap",
      actor: "agent",
      nx: 0.1,
      ny: 0.1,
    });
    vi.advanceTimersByTime(6_000);
    const second = tracker.record({
      sessionID: "s1",
      deviceId: "dev1",
      kind: "swipe",
      actor: "human",
      nx: 0.2,
      ny: 0.2,
      nx2: 0.8,
      ny2: 0.8,
    });
    vi.advanceTimersByTime(4_000); // exactly TTL since first: still kept (strict >)
    expect(tracker.recent("s1").map((e) => e.id)).toEqual([first.id, second.id]);

    vi.advanceTimersByTime(1);
    expect(tracker.recent("s1").map((e) => e.id)).toEqual([second.id]);

    vi.advanceTimersByTime(10_001);
    expect(tracker.recent("s1")).toEqual([]);
  });

  it("prunes stale events during record as well as recent", () => {
    const tracker = new TouchTrailTracker();
    tracker.record({
      sessionID: "s1",
      deviceId: "dev1",
      kind: "key",
      actor: "agent",
      nx: 0,
      ny: 0,
      label: "BACK",
    });
    vi.advanceTimersByTime(25_000);
    const fresh = tracker.record({
      sessionID: "s1",
      deviceId: "dev1",
      kind: "tap",
      actor: "agent",
      nx: 0.5,
      ny: 0.5,
    });
    expect(tracker.recent("s1")).toEqual([fresh]);
  });

  it("enforces the ring buffer cap", () => {
    const tracker = new TouchTrailTracker({ maxEntries: 3 });
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(
        tracker.record({
          sessionID: "s1",
          deviceId: "dev1",
          kind: "tap",
          actor: "agent",
          nx: i / 10,
          ny: i / 10,
          label: `tap-${i}`,
        }).id,
      );
    }
    const recent = tracker.recent("s1");
    expect(recent).toHaveLength(3);
    expect(recent.map((e) => e.id)).toEqual(ids.slice(2));
    expect(recent.map((e) => e.label)).toEqual(["tap-2", "tap-3", "tap-4"]);

    const defaultTracker = new TouchTrailTracker();
    for (let i = 0; i < 25; i += 1) {
      defaultTracker.record({
        sessionID: "s1",
        deviceId: "dev1",
        kind: "tap",
        actor: "agent",
        nx: 0,
        ny: 0,
        label: `d${i}`,
      });
    }
    const recentDefault = defaultTracker.recent("s1");
    expect(recentDefault).toHaveLength(20);
    expect(recentDefault[0].label).toBe("d5");
    expect(recentDefault[19].label).toBe("d24");
  });

  it("supports custom TTL and clear()", () => {
    const tracker = new TouchTrailTracker({ ttlMs: 100 });
    tracker.record({
      sessionID: "s1",
      deviceId: "dev1",
      kind: "tap",
      actor: "agent",
      nx: 0.5,
      ny: 0.5,
    });
    tracker.record({
      sessionID: "s2",
      deviceId: "dev2",
      kind: "tap",
      actor: "agent",
      nx: 0.5,
      ny: 0.5,
    });
    vi.advanceTimersByTime(50);
    expect(tracker.recent("s1")).toHaveLength(1);
    vi.advanceTimersByTime(51);
    expect(tracker.recent("s1")).toEqual([]);

    tracker.record({
      sessionID: "s2",
      deviceId: "dev2",
      kind: "tap",
      actor: "agent",
      nx: 0.5,
      ny: 0.5,
    });
    tracker.clear("s2");
    expect(tracker.recent("s2")).toEqual([]);
    expect(() => tracker.clear("unknown")).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// CrashWatchdog
// ---------------------------------------------------------------------------

function makeCrash(overrides: Partial<CrashReport> = {}): CrashReport {
  return {
    id: "crash_1",
    detectedAt: 1_700_000_000_000,
    timestamp: "12-20 09:00:00.000",
    processName: "com.example.app",
    pid: 4321,
    exception: "java.lang.IllegalStateException: boom",
    summary: "IllegalStateException",
    stackTrace: "at com.example.app.MainActivity.onCreate(MainActivity.kt:42)",
    packageName: "com.example.app",
    ...overrides,
  };
}

describe("CrashWatchdog", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("deduplicates identical crashes and fires onCrash once per distinct crash", async () => {
    const calls: CrashReport[] = [];
    const first = makeCrash();
    let next: CrashReport | null = first;
    const watchdog = new CrashWatchdog({
      sessionID: "s1",
      deviceId: "dev1",
      fetchCrash: async () => next,
      onCrash: (crash) => {
        calls.push(crash);
      },
    });

    expect(await watchdog.checkNow()).toEqual(first);
    expect(calls).toEqual([first]);
    expect(watchdog.getLatest()).toEqual(first);

    // Same timestamp/exception/pid -> deduplicated, even with different id/summary.
    next = makeCrash({ id: "crash_1b", summary: "Different summary" });
    expect(await watchdog.checkNow()).toEqual(next);
    expect(calls).toHaveLength(1);
    expect(watchdog.getLatest()).toEqual(next);

    // Same exception + pid but different timestamp -> distinct crash.
    const second = makeCrash({
      id: "crash_2",
      timestamp: "12-20 09:01:00.000",
      exception: "java.lang.NullPointerException: nope",
    });
    next = second;
    expect(await watchdog.checkNow()).toEqual(second);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(second);

    // Same timestamp + exception but different pid -> distinct crash.
    const third = makeCrash({ id: "crash_3", pid: 9999 });
    next = third;
    expect(await watchdog.checkNow()).toEqual(third);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(third);
    expect(CrashWatchdog.crashKey(first)).toBe("12-20 09:00:00.000|java.lang.IllegalStateException: boom|4321");
  });

  it("clears latest without forgetting seen crashes", async () => {
    const calls: CrashReport[] = [];
    const first = makeCrash();
    let next: CrashReport | null = first;
    const watchdog = new CrashWatchdog({
      sessionID: "s1",
      deviceId: "dev1",
      fetchCrash: async () => next,
      onCrash: (crash) => {
        calls.push(crash);
      },
    });

    await watchdog.checkNow();
    expect(watchdog.getLatest()).toEqual(first);
    watchdog.clearLatest();
    expect(watchdog.getLatest()).toBeNull();

    next = first;
    await watchdog.checkNow();
    expect(calls).toHaveLength(1);
    expect(watchdog.getLatest()).toEqual(first);

    next = null;
    expect(await watchdog.checkNow()).toBeNull();
    expect(watchdog.getLatest()).toEqual(first);
  });

  it("never overlaps polls and shares the in-flight promise", async () => {
    let fetchCount = 0;
    let gate = deferred<CrashReport | null>();
    const watchdog = new CrashWatchdog({
      sessionID: "s1",
      deviceId: "dev1",
      fetchCrash: async () => {
        fetchCount += 1;
        return gate.promise;
      },
      onCrash: () => {},
    });

    const p1 = watchdog.checkNow();
    const p2 = watchdog.checkNow();
    expect(p2).toBe(p1);
    await tick();
    expect(fetchCount).toBe(1);

    const first = makeCrash();
    gate.resolve(first);
    await expect(p1).resolves.toEqual(first);
    await expect(p2).resolves.toEqual(first);

    gate = deferred<CrashReport | null>();
    const p3 = watchdog.checkNow();
    const p4 = watchdog.checkNow();
    expect(p4).toBe(p3);
    await tick();
    expect(fetchCount).toBe(2);

    gate.resolve(null);
    await expect(p3).resolves.toBeNull();
    await tick();
    expect(watchdog.getLatest()).toEqual(first);
  });

  it("swallows fetch and listener failures and keeps running", async () => {
    let mode: "throw" | "ok" = "throw";
    let listenerCalls = 0;
    const watchdog = new CrashWatchdog({
      sessionID: "s1",
      deviceId: "dev1",
      fetchCrash: async () => {
        if (mode === "throw") throw new Error("adb failed");
        return makeCrash();
      },
      onCrash: () => {
        listenerCalls += 1;
        throw new Error("listener failed");
      },
    });

    await expect(watchdog.checkNow()).resolves.toBeNull();
    expect(watchdog.getLatest()).toBeNull();

    mode = "ok";
    await expect(watchdog.checkNow()).resolves.toEqual(makeCrash());
    expect(listenerCalls).toBe(1);
    expect(watchdog.getLatest()).toEqual(makeCrash());

    // Seen even though the listener threw.
    await expect(watchdog.checkNow()).resolves.toEqual(makeCrash());
    expect(listenerCalls).toBe(1);
  });

  it("polls on an interval when started and aborts on stop", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let lastSignal: AbortSignal | undefined;
    const watchdog = new CrashWatchdog({
      sessionID: "s1",
      deviceId: "dev1",
      pollIntervalMs: 100,
      fetchCrash: async (signal) => {
        calls += 1;
        lastSignal = signal;
        return null;
      },
      onCrash: () => {},
    });

    expect(watchdog.isRunning()).toBe(false);
    watchdog.start();
    expect(watchdog.isRunning()).toBe(true);
    watchdog.start(); // idempotent
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(lastSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(3);

    watchdog.stop();
    expect(watchdog.isRunning()).toBe(false);
    expect(lastSignal?.aborted).toBe(true);
    watchdog.stop(); // idempotent
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(3);
  });

  it("does not start an overlapping timer poll while a fetch is still in flight", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pending = new Promise<CrashReport | null>(() => {});
    const watchdog = new CrashWatchdog({
      sessionID: "s1",
      deviceId: "dev1",
      pollIntervalMs: 50,
      fetchCrash: async () => {
        calls += 1;
        return pending;
      },
      onCrash: () => {},
    });

    watchdog.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(1);
    watchdog.stop();
    expect(watchdog.isRunning()).toBe(false);
  });
});
