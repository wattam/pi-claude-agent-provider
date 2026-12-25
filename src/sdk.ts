import { SDK_MISSING } from "./messages.ts";

export type ClaudeSdk = typeof import("@anthropic-ai/claude-agent-sdk");

type ToolServerModule = typeof import("./tools/server.ts");

let loading: Promise<ClaudeSdk> | undefined;

/** Loads the Agent SDK on first use so Pi starts without it; a failed import is retried on the next call. */
export function loadSdk(): Promise<ClaudeSdk> {
    loading ??= import("@anthropic-ai/claude-agent-sdk").catch((cause: unknown) => {
        loading = undefined;
        throw new Error(SDK_MISSING, { cause });
    });
    return loading;
}

/** Loads the tool server on first use, because its MCP SDK import takes most of the extension's load time. */
export async function loadToolServer(): Promise<ToolServerModule> {
    try {
        return await import("./tools/server.ts");
    } catch (cause) {
        throw new Error(SDK_MISSING, { cause });
    }
}
