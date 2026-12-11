import type { HookCallback, McpSdkServerConfigWithInstance, Options } from "@anthropic-ai/claude-agent-sdk";
import { toToolDeclaration, type Tool } from "@earendil-works/pi-ai";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
    CallToolRequestSchema, ListToolsRequestSchema, type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";
import { deadline, deferred, type Deferred } from "../async.js";
import { INTERRUPT_TIMEOUT_MS, TOOL_PREFIX, TOOL_SERVER_NAME } from "../constants.js";
import { piToolName, shortName } from "./names.js";
import type { PendingTools } from "./pending.js";

export interface ToolServer {
    readonly config: McpSdkServerConfigWithInstance;
    /**
     * Replaces the offered tools and, when they differ from the last list Claude Code read, tells Claude Code and waits
     * for it to list them again. Resolves false when Claude Code does not list them within `INTERRUPT_TIMEOUT_MS` or
     * the notification cannot be sent. Rejects with the abort reason when `signal` aborts.
     */
    update(tools: readonly Tool[], signal?: AbortSignal): Promise<boolean>;
}

function toDefinitions(tools: readonly Tool[]): McpTool[] {
    return tools.map((tool): McpTool => ({
        name: shortName(tool.name),
        description: tool.description,
        inputSchema: toToolDeclaration(tool).parameters as McpTool["inputSchema"],
        // Claude Code serializes non-read-only tools, so each handler takes its id from the preceding hook.
        annotations: { readOnlyHint: false },
        _meta: { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": 500_000 },
    }));
}

/** In-process MCP server offering exactly Pi's current tools; each call waits for Pi's own execution result. */
export function createToolServer(initial: readonly Tool[], pending: PendingTools): ToolServer {
    const server = new Server({ name: TOOL_SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
    let tools = initial;
    let definitions = toDefinitions(initial);
    let offered = JSON.stringify(definitions);
    /** The definitions Claude Code last listed; Claude Code lists the launch definitions at startup. */
    let listed = offered;
    let refreshed: Deferred<void> | undefined;
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        listed = offered;
        refreshed?.resolve();
        return { tools: definitions };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const sdkName = TOOL_PREFIX + request.params.name;
        if (piToolName(sdkName, tools) === undefined) {
            throw new Error(`Claude Code called an unregistered Pi tool: ${sdkName}`);
        }
        return pending.call(sdkName);
    });
    // The Agent SDK's public instance type names its higher-level McpServer; the low-level Server speaks the same
    // protocol.
    const instance = server as unknown as McpSdkServerConfigWithInstance["instance"];
    return {
        config: { type: "sdk", name: TOOL_SERVER_NAME, instance },
        async update(next, signal) {
            tools = next;
            definitions = toDefinitions(next);
            offered = JSON.stringify(definitions);
            if (offered === listed) return true;
            const wait = deferred<void>();
            refreshed = wait;
            try {
                await server.sendToolListChanged();
                return await deadline(wait.promise.then(() => true), INTERRUPT_TIMEOUT_MS, () => false, signal);
            } catch (error) {
                if (signal?.aborted) throw error;
                return false;
            } finally {
                if (refreshed === wait) refreshed = undefined;
            }
        },
    };
}

/** PreToolUse hook that announces each tool-use id before Claude Code invokes the MCP handler. */
export function createToolHooks(pending: PendingTools): Options["hooks"] {
    const before: HookCallback = async (input) => {
        if (input.hook_event_name === "PreToolUse") pending.before(input.tool_use_id, input.tool_name);
        return {};
    };
    // Without the id this hook announces, the MCP handler cannot tell which call it serves, so a failed callback
    // must block the call instead of letting Claude Code run it uncorrelated (Claude Code 2.1.317).
    return { PreToolUse: [{ hooks: [before], onFailure: "block" }] };
}
