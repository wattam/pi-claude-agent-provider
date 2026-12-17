import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { contentText, type Api, type Model } from "@earendil-works/pi-ai";
import type { ClaudeSession } from "./claude-session.js";
import { ClaudeStreamConverter } from "./converter.js";
import { oneShotEmpty, oneShotIncomplete, oneShotToolCall, type OneShotTask } from "./messages.js";
import type { PiStreamWriter } from "./stream-writer.js";

function toolStop(reason: string | null): boolean {
    return reason === "tool_use" || reason === "deferred_tool_use";
}

function toolBlock({ type }: { type: string }): boolean {
    return type === "tool_use" || type.endsWith("_tool_use") || type === "tool_result" || type.endsWith("_tool_result");
}

function usedServerTools(usage?: { server_tool_use?: object | null }): boolean {
    return Object.values(usage?.server_tool_use ?? {}).some(count => typeof count === "number" && count > 0);
}

/** Tool evidence invalidates a one-shot reply even if the tool is unknown or the query already reported success. */
export function checkOneShotTools(message: SDKMessage, task: OneShotTask): void {
    if ("parent_tool_use_id" in message && message.parent_tool_use_id != null) throw new Error(oneShotToolCall(task));
    let tool = false;
    switch (message.type) {
        case "tool_use_summary":
        case "tool_progress":
            tool = true;
            break;
        case "system":
            tool = message.subtype === "permission_denied" || ("tool_use_id" in message && message.tool_use_id != null)
                || ((message.subtype === "task_notification" || message.subtype === "task_progress") && (message.usage?.tool_uses ?? 0) > 0)
                || (message.subtype === "task_progress" && message.last_tool_name != null);
            break;
        case "result":
            tool = toolStop(message.stop_reason) || !!message.permission_denials?.length || usedServerTools(message.usage)
                || Object.values(message.modelUsage ?? {}).some(usage => usage.webSearchRequests > 0)
                || ("deferred_tool_use" in message && !!message.deferred_tool_use);
            break;
        case "user":
            tool = message.tool_use_result != null || (Array.isArray(message.message.content) && message.message.content.some(toolBlock));
            break;
        case "assistant":
            tool = toolStop(message.message.stop_reason) || message.message.content.some(toolBlock) || usedServerTools(message.message.usage);
            break;
        case "stream_event": {
            const { event } = message;
            if (event.type === "content_block_start") tool = toolBlock(event.content_block);
            if (event.type === "message_start") {
                tool = toolStop(event.message.stop_reason) || event.message.content.some(toolBlock) || usedServerTools(event.message.usage);
            }
            if (event.type === "message_delta") tool = toolStop(event.delta.stop_reason) || usedServerTools(event.usage);
            break;
        }
    }
    if (tool) throw new Error(oneShotToolCall(task));
}

export async function readOneShot(
    session: ClaudeSession,
    model: Model<Api>,
    writer: PiStreamWriter,
    signal: AbortSignal,
    task: OneShotTask,
): Promise<"stop" | "length"> {
    const converter = new ClaudeStreamConverter(writer, [], model, { acceptAssistantBlocks: true });
    let finished = false;
    let capped = false;
    let incomplete = false;
    let streamOpen = false;
    const openBlocks = new Set<number>();
    function observeStop(reason: string | null): void {
        if (reason === "max_tokens" || reason === "model_context_window_exceeded") capped = true;
        else if (reason === "end_turn" || reason === "stop_sequence") finished = true;
        else if (reason != null) incomplete = true;
    }
    try {
        const result = await session.readStep(async message => {
            checkOneShotTools(message, task);
            if (message.type === "assistant" && message.parent_tool_use_id === null) {
                observeStop(message.message.stop_reason);
                if (message.error === "max_output_tokens") capped = true;
                if (message.aborted || (message.error && message.error !== "max_output_tokens")) incomplete = true;
            } else if (message.type === "stream_event" && message.parent_tool_use_id === null) {
                const { event } = message;
                switch (event.type) {
                    case "message_start":
                        incomplete ||= streamOpen;
                        streamOpen = true;
                        observeStop(event.message.stop_reason);
                        break;
                    case "content_block_start":
                        incomplete ||= !streamOpen || openBlocks.has(event.index);
                        openBlocks.add(event.index);
                        break;
                    case "content_block_delta":
                        incomplete ||= !openBlocks.has(event.index);
                        break;
                    case "content_block_stop":
                        if (!openBlocks.delete(event.index)) incomplete = true;
                        break;
                    case "message_delta":
                        incomplete ||= !streamOpen || openBlocks.size > 0;
                        observeStop(event.delta.stop_reason);
                        break;
                    case "message_stop":
                        incomplete ||= !streamOpen || openBlocks.size > 0;
                        streamOpen = false;
                        break;
                }
            }
            converter.accept(message);
        }, () => false, signal);
        if (result === "tools") throw new Error(oneShotToolCall(task));
        const failure = converter.failure(result);
        if (failure !== undefined) throw new Error(failure);
        observeStop(result.stop_reason);
        // The result describes how the turn stopped, not whether the streamed content arrived in full.
        // Older producers omit the sequence. A nonzero first index means an earlier result was lost.
        if (incomplete || streamOpen || result.stop_reason === undefined || result.num_turns !== 1
            || (result.result_index !== undefined && result.result_index !== 0)
            || (result.queued_turn_count ?? 0) > 0 || (!finished && !capped)) throw new Error(oneShotIncomplete(task));
        if (capped) return "length";
        if (!contentText(writer.output.content).trim()) throw new Error(oneShotEmpty(task));
        return "stop";
    } finally {
        converter.finishUsage();
    }
}
