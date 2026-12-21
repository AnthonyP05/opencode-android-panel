import { Rpc } from "@opencode/plugin/rpc";

const ANY_OBJECT = {
  type: "object",
  additionalProperties: true,
} as const;

const SESSION_INPUT = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: true,
} as const;

const COMMON_ERRORS = {
  android_error: {
    type: "object",
    properties: {
      code: { type: "string" },
      mayHaveExecuted: { type: "boolean" },
      details: { type: "object", additionalProperties: true },
    },
    required: ["code"],
    additionalProperties: true,
  },
} as const;

export const AndroidPanelRpc = Rpc.define({
  id: "android-panel",
  methods: {
    state: {
      input: SESSION_INPUT,
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    devices: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          refresh: { type: "boolean" },
        },
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    attach: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          deviceId: { type: "string" },
          serial: { type: "string" },
          avdName: { type: "string" },
          boot: { type: "boolean" },
        },
        required: ["sessionID"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    detach: {
      input: SESSION_INPUT,
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    setAgentAccess: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["sessionID", "enabled"],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    viewerOpen: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          viewerId: { type: "string" },
          preferLocalWs: { type: "boolean" },
        },
        required: ["sessionID", "viewerId"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    viewerHeartbeat: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          viewerId: { type: "string" },
        },
        required: ["sessionID", "viewerId"],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    viewerClose: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          viewerId: { type: "string" },
        },
        required: ["sessionID", "viewerId"],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    getFrame: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          viewerId: { type: "string" },
          cursor: { type: "number" },
          waitMs: { type: "number" },
        },
        required: ["sessionID"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    action: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          kind: { type: "string" },
        },
        required: ["sessionID", "kind"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    screenshot: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          recordFilmstrip: { type: "boolean" },
          label: { type: "string" },
          // Defaults to "png"; "jpeg" and maxWidth need ffmpeg on the server.
          format: { type: "string", enum: ["png", "jpeg"] },
          maxWidth: { type: "number" },
        },
        required: ["sessionID"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    formFactor: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          preset: { type: "string" },
          width: { type: "number" },
          height: { type: "number" },
          density: { type: "number" },
        },
        required: ["sessionID"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    filmstrip: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          // Defaults to "get" when entryId is given, otherwise to "list".
          action: { type: "string" },
          entryId: { type: "string" },
          // Defaults to false for "list"; "get" always returns the entry's data.
          includeData: { type: "boolean" },
          label: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    avd: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          action: { type: "string" },
          // Optional when avdId is given; must name the same AVD when both are.
          name: { type: "string" },
          // Disambiguate same-named AVDs on the server and on Desktop bridges.
          avdId: { type: "string" },
          hostId: { type: "string" },
          source: { type: "string" },
          snapshot: { type: "string" },
          confirm: { type: "boolean" },
          headless: { type: "boolean" },
        },
        required: ["sessionID", "action"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    wireless: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          action: { type: "string" },
          address: { type: "string" },
          code: { type: "string" },
        },
        required: ["sessionID", "action"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    apk: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          action: { type: "string" },
          directory: { type: "string" },
          path: { type: "string" },
          latest: { type: "boolean" },
          launch: { type: "boolean" },
          packageName: { type: "string" },
          url: { type: "string" },
        },
        required: ["sessionID", "action"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    logcat: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          action: { type: "string" },
          packageName: { type: "string" },
          level: { type: "string" },
          filter: { type: "string" },
          tail: { type: "number" },
          buffer: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    setSettings: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          width: { type: "number" },
          jpegQuality: { type: "number" },
          maxFps: { type: "number" },
          mode: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    bridgeRegister: {
      input: {
        type: "object",
        properties: {
          bridgeId: { type: "string" },
          // Token of the current registration; required to take over a live bridgeId.
          bridgeToken: { type: "string" },
          platform: { type: "string" },
          sessionIDs: { type: "array", items: { type: "string" } },
          tools: ANY_OBJECT,
          devices: { type: "array", items: ANY_OBJECT },
          avds: { type: "array", items: ANY_OBJECT },
          // What the bridge supports beyond the base protocol, e.g. "input.batch".
          capabilities: { type: "array", items: { type: "string" } },
        },
        required: ["bridgeId", "platform"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    bridgeHeartbeat: {
      input: {
        type: "object",
        properties: {
          bridgeId: { type: "string" },
          bridgeToken: { type: "string" },
          sessionIDs: { type: "array", items: { type: "string" } },
          devices: { type: "array", items: ANY_OBJECT },
          avds: { type: "array", items: ANY_OBJECT },
        },
        required: ["bridgeId", "bridgeToken"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    bridgeUnregister: {
      input: {
        type: "object",
        properties: {
          bridgeId: { type: "string" },
          bridgeToken: { type: "string" },
          // The bridge means to return (a window reload): hold its device leases
          // for the reconnect grace window instead of releasing them at once.
          keepLeases: { type: "boolean" },
        },
        required: ["bridgeId", "bridgeToken"],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    bridgeCommandPoll: {
      input: {
        type: "object",
        properties: {
          bridgeId: { type: "string" },
          bridgeToken: { type: "string" },
          waitMs: { type: "number" },
        },
        required: ["bridgeId", "bridgeToken"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    bridgeCommandResult: {
      input: {
        type: "object",
        properties: {
          bridgeId: { type: "string" },
          bridgeToken: { type: "string" },
          commandId: { type: "string" },
          ok: { type: "boolean" },
        },
        required: ["bridgeId", "bridgeToken", "commandId", "ok"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    bridgeBlobGet: {
      input: {
        type: "object",
        properties: {
          bridgeId: { type: "string" },
          bridgeToken: { type: "string" },
          blobId: { type: "string" },
          offset: { type: "number" },
          length: { type: "number" },
        },
        required: ["bridgeId", "bridgeToken", "blobId", "offset", "length"],
        additionalProperties: false,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    bridgeEvent: {
      input: {
        type: "object",
        properties: {
          bridgeId: { type: "string" },
          bridgeToken: { type: "string" },
          sessionID: { type: "string" },
          deviceSerial: { type: "string" },
          kind: { type: "string" },
        },
        required: ["bridgeId", "bridgeToken", "kind"],
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
    // The plugin's last 100 diagnostic events (attach/detach, bridge lifecycle,
    // display changes, stream tier changes, failed calls by error code).
    diagnostics: {
      input: {
        type: "object",
        properties: {
          // Return only events recorded after this sequence number.
          sinceSeq: { type: "number" },
        },
        additionalProperties: true,
      },
      output: ANY_OBJECT,
      errors: COMMON_ERRORS,
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          state: ANY_OBJECT,
        },
        required: ["sessionID"],
        additionalProperties: true,
      },
    },
    activity: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          active: { type: "boolean" },
          actor: { type: "string" },
          action: { type: "string" },
        },
        required: ["sessionID", "active"],
        additionalProperties: true,
      },
    },
    touch: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          trail: ANY_OBJECT,
        },
        required: ["sessionID", "trail"],
        additionalProperties: true,
      },
    },
    crash: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          crash: ANY_OBJECT,
        },
        required: ["sessionID", "crash"],
        additionalProperties: true,
      },
    },
    filmstrip: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          count: { type: "number" },
          latest: ANY_OBJECT,
        },
        required: ["sessionID", "count"],
        additionalProperties: true,
      },
    },
  },
});

export default AndroidPanelRpc;

