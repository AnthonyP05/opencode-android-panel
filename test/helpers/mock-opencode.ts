import type { FakeAndroidEnv } from "./fake-adb.ts";
import pluginDefault from "../../src/index.ts";

export interface RpcEnvelope {
  ok: boolean;
  status: number;
  json?: any;
  text: string;
  error?: string;
}

export interface ToolRegistration {
  name: string;
  description: string;
  input: any;
  options: any;
  execute: (input: any, context: any) => Promise<any>;
}

export interface RpcEventRecord {
  name: string;
  data: any;
}

export interface PluginHostOptions {
  env: FakeAndroidEnv;
  workspaceDir: string;
  pluginOptions?: Record<string, unknown>;
  permission?: (input: any) => Promise<void> | void;
}

export interface PluginHost {
  rpcDefinition: any;
  rpcHandlers: Record<string, (input: any, context: any) => Promise<any>>;
  tools: Map<string, ToolRegistration>;
  namespace: any;
  skills: any[];
  rpcEvents: RpcEventRecord[];
  permissionCalls: any[];
  setPermission(fn: (input: any) => Promise<void> | void): void;
  invokeRpc(method: string, input?: any): Promise<RpcEnvelope>;
  callRpc(method: string, input?: any): Promise<any>;
  makeToolContext(sessionID: string, signal?: AbortSignal): any;
  callTool(name: string, input: any, sessionID: string, signal?: AbortSignal): Promise<any>;
  pushSessionEvent(event: any): void;
  onRpcEvent(listener: (event: { type: string; data: any }) => void): () => void;
  dispose(): Promise<void>;
}

function createEventStream() {
  const items: any[] = [];
  const waiters: Array<(result: IteratorResult<any>) => void> = [];
  let closed = false;
  return {
    push(item: any) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: item, done: false });
      else items.push(item);
    },
    close() {
      closed = true;
      while (waiters.length > 0) {
        waiters.shift()!({ value: undefined, done: true });
      }
    },
    async *subscribe(options?: { signal?: AbortSignal }): AsyncIterable<any> {
      const signal = options?.signal;
      while (!closed && !signal?.aborted) {
        if (items.length > 0) {
          yield items.shift();
          continue;
        }
        const result = await new Promise<IteratorResult<any>>((resolve) => {
          let settled = false;
          const finish = (value: IteratorResult<any>) => {
            if (settled) return;
            settled = true;
            resolve(value);
          };
          waiters.push(finish);
          if (signal) {
            signal.addEventListener("abort", () => finish({ value: undefined, done: true }), {
              once: true,
            });
          }
        });
        if (result.done) return;
        yield result.value;
      }
    },
  };
}

export async function createPluginHost(opts: PluginHostOptions): Promise<PluginHost> {
  const eventStream = createEventStream();
  const rpcListeners = new Set<(event: { type: string; data: any }) => void>();
  const rpcEvents: RpcEventRecord[] = [];
  const permissionCalls: any[] = [];
  let permissionBehavior: (input: any) => Promise<void> | void =
    opts.permission ?? (async () => {});
  const tools = new Map<string, ToolRegistration>();
  const skills: any[] = [];
  let namespace: any = null;
  let rpcDefinition: any = null;
  let rpcHandlers: Record<string, (input: any, context: any) => Promise<any>> = {};
  let registeredTools = false;

  const toolTransform = async (callback: (editor: any) => void) => {
    const editor = {
      list: () => Array.from(tools.values()),
      get: (id: string) => tools.get(id),
      namespace: (ns: any) => {
        namespace = ns;
      },
      add: (tool: ToolRegistration) => {
        tools.set(tool.name, tool);
      },
      update: () => {},
      remove: (id: string) => {
        tools.delete(id);
      },
    };
    callback(editor);
    registeredTools = true;
    return {
      dispose: async () => {
        tools.clear();
        registeredTools = false;
      },
    };
  };

  const rpcRegister = async (definition: any, handlers: any) => {
    rpcDefinition = definition;
    rpcHandlers = handlers;
    return {
      dispose: async () => {},
      events: {
        emit: async (name: string, data: any) => {
          rpcEvents.push({ name, data });
          const event = { type: `rpc.android-panel.${name}`, data };
          for (const listener of Array.from(rpcListeners)) {
            try {
              listener(event);
            } catch {
              // Event listener failures do not break the emitter.
            }
          }
        },
      },
    };
  };

  const skillTransform = async (callback: (editor: any) => void) => {
    const editor = {
      list: () => skills.slice(),
      get: (id: string) => skills.find((skill) => skill.id === id),
      add: (skill: any) => {
        skills.push(skill);
      },
      update: () => {},
      remove: (id: string) => {
        const idx = skills.findIndex((skill) => skill.id === id);
        if (idx >= 0) skills.splice(idx, 1);
      },
    };
    callback(editor);
    return { dispose: async () => {} };
  };

  const ctx: any = {
    app: {},
    location: { directory: opts.workspaceDir },
    options: opts.pluginOptions ?? {},
    tool: { transform: toolTransform, reload: async () => {}, list: async () => Array.from(tools.values()), hook: async () => ({ dispose: async () => {} }) },
    rpc: { register: rpcRegister },
    skill: { transform: skillTransform, reload: async () => {} },
    event: { subscribe: (options?: any) => eventStream.subscribe(options) },
    permission: {
      assert: async (input: any) => {
        permissionCalls.push(input);
        await permissionBehavior(input);
      },
      hook: async () => ({ dispose: async () => {} }),
      list: async () => [],
      get: async () => null,
      reply: async () => {},
    },
  };

  const cleanup = await pluginDefault.setup(ctx);

  const invokeRpc = async (method: string, input?: any): Promise<RpcEnvelope> => {
    const handler = rpcHandlers[method];
    if (typeof handler !== "function") {
      const error = { type: "rpc.method_not_found", message: `Unknown RPC method: ${method}` };
      return {
        ok: false,
        status: 404,
        json: { error },
        text: JSON.stringify({ error }),
        error: error.message,
      };
    }
    const callContext = {
      signal: new AbortController().signal,
      error: (type: string, message: string, data?: any) => ({
        type,
        message,
        ...(data !== undefined ? { data } : {}),
      }),
    };
    try {
      const result = await handler(input ?? {}, callContext);
      if (
        result &&
        typeof result === "object" &&
        typeof (result as any).type === "string" &&
        (result as any).type === "android_error"
      ) {
        return {
          ok: false,
          status: 400,
          json: { error: result },
          text: JSON.stringify({ error: result }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: { output: result },
        text: JSON.stringify({ output: result }),
      };
    } catch (err) {
      const error = {
        type: "rpc.internal",
        message: err instanceof Error ? err.message : String(err),
      };
      return {
        ok: false,
        status: 500,
        json: { error },
        text: JSON.stringify({ error }),
        error: error.message,
      };
    }
  };

  const callRpc = async (method: string, input?: any): Promise<any> => {
    const response = await invokeRpc(method, input);
    if (!response.ok) {
      const error = response.json?.error ?? {
        type: "rpc.internal",
        message: response.error ?? "RPC failed",
      };
      throw error;
    }
    return response.json?.output;
  };

  const makeToolContext = (sessionID: string, signal?: AbortSignal): any => ({
    sessionID,
    agent: "build",
    messageID: "msg_test",
    id: "call_test",
    signal: signal ?? new AbortController().signal,
    progress: async () => {},
    codemode: false,
    tool: {
      call: async () => {
        throw new Error("nested tool calls are not implemented in this mock");
      },
    },
  });

  const callTool = async (
    name: string,
    input: any,
    sessionID: string,
    signal?: AbortSignal,
  ): Promise<any> => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    return tool.execute(input ?? {}, makeToolContext(sessionID, signal));
  };

  return {
    rpcDefinition,
    rpcHandlers,
    tools,
    get namespace() {
      return namespace;
    },
    get skills() {
      return skills;
    },
    rpcEvents,
    permissionCalls,
    setPermission(fn) {
      permissionBehavior = fn;
    },
    invokeRpc,
    callRpc,
    makeToolContext,
    callTool,
    pushSessionEvent(event: any) {
      eventStream.push(event);
    },
    onRpcEvent(listener) {
      rpcListeners.add(listener);
      return () => rpcListeners.delete(listener);
    },
    async dispose() {
      eventStream.close();
      if (typeof cleanup === "function") {
        await cleanup();
      }
    },
  };
}

export function waitFor(cond: () => boolean, timeoutMs = 5000, label = "condition"): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      try {
        if (cond()) {
          resolve();
          return;
        }
      } catch {
        // Keep polling until the deadline.
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setTimeout(check, 10);
    };
    check();
  });
}

export function extractToolError(err: unknown): { message: string; metadata: Record<string, any> } {
  const rec = (err ?? {}) as Record<string, any>;
  return {
    message: typeof rec.message === "string" ? rec.message : String(err),
    metadata: rec.metadata && typeof rec.metadata === "object" ? rec.metadata : {},
  };
}
