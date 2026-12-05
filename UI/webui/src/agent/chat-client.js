import { state } from "../state/index.js";
import { modelProviderMap } from "../components/side-panel.js";
import { sanitizeMessage, cleanErrorMessage } from "./sanitizer.js";
import { getActiveContextFilterer } from "./context-filter.js";
import { logEvent } from "../utils/logger.js";

export class StreamStallError extends Error {
    constructor(message = "Stream connection stalled: no data received within expected window.", details = {}) {
        super(message);
        this.name = "StreamStallError";
        this.isStall = true;
        this.partialText = details.partialText || "";
        this.partialContent = details.partialContent || "";
        this.accumulatedReasoning = details.accumulatedReasoning || "";
        this.toolCalls = details.toolCalls || [];
    }
}

export class StreamDroppedError extends Error {
    constructor(message = "Stream connection dropped mid-response.", details = {}) {
        super(message);
        this.name = "StreamDroppedError";
        this.isDropped = true;
        this.partialText = details.partialText || "";
        this.partialContent = details.partialContent || "";
        this.accumulatedReasoning = details.accumulatedReasoning || "";
        this.toolCalls = details.toolCalls || [];
    }
}

/**
 * Sends messages to LLM backends (either Puter.js in-browser or /api/chat backend endpoint)
 * and normalizes the response.
 *
 * @param {Array<Object>} messages
 * @param {Object} options
 * @param {string} options.model
 * @param {Array<Object>} options.tools
 * @returns {Promise<Object>}
 */
export async function callChatModel(messages, { model, provider: explicitProvider, tools, signal, onChunk, onToolChunk, system_server } = {}) {
    const modelSelect = typeof document !== "undefined" ? document.getElementById("modelSelect") : null;
    const selectedOption = modelSelect?.selectedOptions?.[0];
    const currentSession = (state.currentChatId && state.chatSessions[state.currentChatId]) ? state.chatSessions[state.currentChatId] : null;

    let effectiveModel = model || currentSession?.model || modelSelect?.value || "gemini-2.5-flash";
    if (effectiveModel === "dots-3-note-preview:free") {
        effectiveModel = "dots-studio/dots-3-note-preview:free";
    }

    const providerFromSelect = (selectedOption && (selectedOption.value === effectiveModel || !model)) ? selectedOption.dataset.provider : null;
    const mappedProvider = modelProviderMap[effectiveModel];
    const provider = explicitProvider || providerFromSelect || currentSession?.provider || mappedProvider || (
        (typeof effectiveModel === "string" && (effectiveModel.startsWith("claude-") || effectiveModel.startsWith("gpt-") || effectiveModel.startsWith("deepseek-"))) ? "puter" : null
    );

    let rawCleaned = Array.isArray(messages) ? messages.map(sanitizeMessage).filter(Boolean) : [];
    if (system_server && provider === "puter") {
        const serverStr = typeof system_server === "string" ? system_server : JSON.stringify(system_server);
        rawCleaned = rawCleaned.map((m, idx) => {
            if (idx === 0 && m.role === "system") {
                return { ...m, content: `${m.content}\n\n<system_server>\n${serverStr}\n</system_server>` };
            }
            return m;
        });
    }

    const filterer = getActiveContextFilterer();
    const cleanedMessages = filterer.filterMessages(rawCleaned);

    if (provider === "puter") {
        if (typeof puter === "undefined" || !puter?.ai?.chat) {
            const err = new Error("Puter client library is not loaded.");
            err.statusCode = 503;
            throw err;
        }
        try {
            const shouldStream = Boolean(onChunk && (!tools || tools.length === 0));
            const puterRes = await puter.ai.chat(cleanedMessages, {
                model: effectiveModel,
                tools,
                stream: shouldStream
            });

            if (shouldStream && puterRes && typeof puterRes[Symbol.asyncIterator] === "function") {
                let accumulated = "";
                for await (const part of puterRes) {
                    const textChunk = part?.text || (typeof part === "string" ? part : "");
                    if (textChunk) {
                        accumulated += textChunk;
                        if (onChunk) onChunk(textChunk, accumulated);
                    }
                }
                return {
                    message: {
                        role: "assistant",
                        content: accumulated
                    }
                };
            }

            if (!puterRes || puterRes.error) {
                const cleanErr = cleanErrorMessage(puterRes?.error || "Puter model returned no response");
                const err = new Error(cleanErr);
                err.statusCode = 400;
                throw err;
            }
            return puterRes;
        } catch (err) {
            const cleanErr = cleanErrorMessage(err?.message || (typeof err === "object" ? JSON.stringify(err) : String(err)));
            const e = new Error(cleanErr);
            e.statusCode = err?.statusCode || 400;
            throw e;
        }
    }

    const activeSignal = signal || (state.currentChatId && state.activeGenerations[state.currentChatId]?.abortController?.signal);

    // Composite abort controller to abort stream either on user cancellation or watchdog timeout
    const streamController = new AbortController();
    let currentReader = null;
    let watchdogTimer = null;

    const disarmWatchdog = () => {
        if (watchdogTimer) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
        }
        state.activeStreamWatchdog = null;
    };

    const onParentAbort = () => {
        disarmWatchdog();
        try {
            if (currentReader) {
                currentReader.cancel("Generation stopped by user").catch(() => {});
            }
        } catch (_) {}
        try {
            streamController.abort();
        } catch (_) {}
    };
    if (activeSignal) {
        if (activeSignal.aborted) {
            const err = new Error("Generation stopped by user");
            err.name = "AbortError";
            throw err;
        }
        activeSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    // Stream when onChunk callback is provided
    const shouldStream = Boolean(onChunk);

    let accumulatedContent = "";
    let accumulatedReasoning = "";
    const toolCallsMap = {};
    let buffer = "";

    // Detect if current model is running via local inference (KoboldCPP, llama.cpp, Ollama, vLLM, GGUF file paths)
    const isLocalModel = Boolean(
        provider === "local" ||
        provider === "koboldcpp" ||
        providerFromSelect === "local" ||
        providerFromSelect === "koboldcpp" ||
        (typeof effectiveModel === "string" && (
            effectiveModel.startsWith("/") ||
            effectiveModel.startsWith("http://") ||
            effectiveModel.includes("localhost") ||
            effectiveModel.includes("127.0.0.1") ||
            effectiveModel.endsWith(".gguf") ||
            effectiveModel.includes(".gguf:") ||
            effectiveModel.toLowerCase().includes("kobold") ||
            effectiveModel.toLowerCase().includes("ollama")
        )) ||
        modelProviderMap[effectiveModel] === "local" ||
        modelProviderMap[effectiveModel] === "koboldcpp"
    );

    // Client-side Dead Man's Watchdog (Stall Detection & Dynamic Timer Control)
    const rejectStreamTimeout = Boolean(state.config?.Agent?.RejectStreamTimeout);
    const configuredTimeoutSec = Number(state.config?.Agent?.StreamTimeoutSeconds);
    const configuredTimeoutMs = (configuredTimeoutSec !== undefined && !isNaN(configuredTimeoutSec))
        ? (configuredTimeoutSec <= 0 ? 0 : configuredTimeoutSec * 1000)
        : (Number(state.config?.Agent?.StreamInitialTimeoutMs) || 60000);

    let watchdogDisabled = rejectStreamTimeout || configuredTimeoutMs === 0;

    // For local models, automatically scale timeout floor up to 5 minutes (300,000 ms = 300s)
    // so long prompt evaluation / ingestion phases on CPU or large models do not prematurely abort.
    const localTimeoutFloorMs = 300000;
    let currentTimeoutMs = configuredTimeoutMs;
    if (!watchdogDisabled) {
        if (isLocalModel) {
            currentTimeoutMs = Math.max(configuredTimeoutMs || 0, localTimeoutFloorMs);
        } else {
            currentTimeoutMs = configuredTimeoutMs || 60000;
        }
    }
    let lastActivityTime = Date.now();
    let isStalled = false;

    const armWatchdog = (timeoutMs = currentTimeoutMs) => {
        lastActivityTime = Date.now();
        if (watchdogTimer) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
        }
        if (watchdogDisabled || timeoutMs <= 0) {
            return;
        }
        currentTimeoutMs = timeoutMs;
        watchdogTimer = setTimeout(() => {
            isStalled = true;
            logEvent("STREAM_STALL_WATCHDOG_TRIGGERED", {
                model: effectiveModel,
                timeoutMs,
                receivedContentLength: accumulatedContent.length,
                receivedReasoningLength: accumulatedReasoning.length
            });
            try {
                if (currentReader) {
                    currentReader.cancel("Stream stalled: no data received within timeout window").catch(() => {});
                }
            } catch (_) {}
            try {
                const stallReason = new Error("Stream connection stalled");
                stallReason.isStall = true;
                streamController.abort(stallReason);
            } catch (_) {}
        }, timeoutMs);
    };

    // Expose active watchdog controller so user can extend, shorten, or reject during stream
    state.activeStreamWatchdog = {
        isLocal: isLocalModel,
        extend(seconds = 30) {
            if (watchdogDisabled) return;
            const extraMs = (Number(seconds) || 30) * 1000;
            const elapsed = Date.now() - lastActivityTime;
            const remaining = Math.max(0, currentTimeoutMs - elapsed);
            armWatchdog(remaining + extraMs);
            if (typeof this.onUpdate === "function") this.onUpdate();
        },
        shorten(seconds = 15) {
            if (watchdogDisabled) return;
            const subMs = (Number(seconds) || 15) * 1000;
            const elapsed = Date.now() - lastActivityTime;
            const remaining = Math.max(0, currentTimeoutMs - elapsed);
            const newRemaining = Math.max(3000, remaining - subMs);
            armWatchdog(newRemaining);
            if (typeof this.onUpdate === "function") this.onUpdate();
        },
        reject() {
            watchdogDisabled = true;
            disarmWatchdog();
            if (typeof this.onUpdate === "function") this.onUpdate();
        },
        getRemainingSeconds() {
            if (watchdogDisabled || currentTimeoutMs <= 0) return Infinity;
            const elapsed = Date.now() - lastActivityTime;
            return Math.max(0, Math.round((currentTimeoutMs - elapsed) / 1000));
        },
        isDisabled() {
            return watchdogDisabled;
        }
    };

    // Arm watchdog immediately so stalls before HTTP headers arrive are intercepted
    armWatchdog(currentTimeoutMs);

    let reasoningEffort = null;
    try {
        if (typeof window !== "undefined" && window.chatbox?.getActiveReasoningEffort) {
            reasoningEffort = window.chatbox.getActiveReasoningEffort();
        }
    } catch (_) {}

    let res;
    try {
        res = await fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                model: effectiveModel,
                provider,
                messages: cleanedMessages,
                tools,
                stream: shouldStream,
                system_server,
                options: reasoningEffort ? { reasoning_effort: reasoningEffort } : undefined
            }),
            signal: streamController.signal
        });
    } catch (netErr) {
        disarmWatchdog();
        if (activeSignal) {
            activeSignal.removeEventListener("abort", onParentAbort);
        }
        if (activeSignal?.aborted || (netErr.name === "AbortError" && !isStalled && !streamController.signal.reason?.isStall)) {
            const err = new Error("Generation stopped by user");
            err.name = "AbortError";
            throw err;
        }
        if (isStalled || streamController.signal.reason?.isStall) {
            const timeoutSec = Math.round(currentTimeoutMs / 1000);
            const hint = isLocalModel
                ? ` (Prompt evaluation on local model exceeded ${timeoutSec}s window. You can extend or disable timeouts via the turn header or Settings).`
                : "";
            throw new StreamStallError(`Stream connection stalled: initial response timed out after ${timeoutSec}s before headers arrived.${hint}`, {
                partialText: "",
                partialContent: "",
                accumulatedReasoning: "",
                toolCalls: []
            });
        }
        const err = new Error("Network connection failed or backend server unreachable.");
        err.statusCode = 0;
        throw err;
    }

    // Intercept ANY HTTP status code other than 200 OK (e.g. 429, 400, 401, 403, 404, 500, 502, 503)
    if (!res.ok) {
        disarmWatchdog();
        if (activeSignal) {
            activeSignal.removeEventListener("abort", onParentAbort);
        }
        const errorData = await res.json().catch(() => ({}));
        const rawErr = errorData.error || `HTTP error ${res.status}: ${res.statusText || "Request failed"}`;
        const cleanErr = cleanErrorMessage(rawErr);
        const err = new Error(cleanErr);
        err.statusCode = res.status;
        err.rawError = rawErr;
        throw err;
    }

    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("text/event-stream") && res.body) {
        const reader = res.body.getReader();
        currentReader = reader;
        const decoder = new TextDecoder("utf-8");

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) {
                    disarmWatchdog();
                    break;
                }

                // Chunks received: reset watchdog for next expected chunk
                if (value && value.length > 0) {
                    armWatchdog(currentTimeoutMs);
                }

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n");
                buffer = lines.pop();

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed || !trimmed.startsWith("data:")) continue;
                    const dataStr = trimmed.replace(/^data:\s*/, "");
                    if (dataStr === "[DONE]") {
                        disarmWatchdog();
                        break;
                    }
                    let parsed = null;
                    try {
                        parsed = JSON.parse(dataStr);
                    } catch (_) {
                        continue;
                    }
                    if (parsed?.error) {
                        disarmWatchdog();
                        const err = new Error(parsed.error.message || (typeof parsed.error === "string" ? parsed.error : "Upstream provider error"));
                        err.statusCode = parsed.error.status || parsed.error.code || 500;
                        err.isProviderError = true;
                        throw err;
                    }
                    try {
                        const choice = parsed.choices?.[0] || parsed;
                        const delta = choice?.delta || choice;
                        if (!delta) continue;

                        // 1. Thinking / Reasoning delta (DeepSeek-R1, OpenRouter, Qwen, o1/o3, etc.)
                        const reasoningDelta = delta.reasoning_content || delta.reasoning || "";
                        if (reasoningDelta) {
                            accumulatedReasoning += reasoningDelta;
                            const isReasoningStreamEnabled = state.config?.Agent?.StreamReasoning !== false;
                            if (isReasoningStreamEnabled && onChunk) {
                                const fullDisplay = `<think>\n${accumulatedReasoning}\n</think>\n\n${accumulatedContent}`;
                                onChunk(reasoningDelta, fullDisplay);
                            }
                        }

                        // 2. Content delta
                        const contentDelta = delta.content || (typeof delta.text === "string" ? delta.text : "");
                        if (contentDelta) {
                            accumulatedContent += contentDelta;
                            const isReasoningStreamEnabled = state.config?.Agent?.StreamReasoning !== false;
                            const fullDisplay = (accumulatedReasoning && isReasoningStreamEnabled)
                                ? `<think>\n${accumulatedReasoning}\n</think>\n\n${accumulatedContent}`
                                : accumulatedContent;
                            if (onChunk) onChunk(contentDelta, fullDisplay);
                        }

                        // 3. Tool Calls streaming delta aggregation
                        if (Array.isArray(delta.tool_calls)) {
                            for (const tc of delta.tool_calls) {
                                // Resolve target index robustly across heterogeneous upstream providers:
                                let idx;
                                if (typeof tc.index === "number") {
                                    // If this index is already occupied by a DIFFERENT tool call id, do not concatenate!
                                    if (tc.id && toolCallsMap[tc.index] && toolCallsMap[tc.index].id && toolCallsMap[tc.index].id !== tc.id) {
                                        idx = Object.keys(toolCallsMap).length;
                                    } else {
                                        idx = tc.index;
                                    }
                                } else if (tc.id) {
                                    const matchIdx = Object.keys(toolCallsMap).find(k => toolCallsMap[k].id === tc.id);
                                    idx = matchIdx !== undefined ? Number(matchIdx) : Object.keys(toolCallsMap).length;
                                } else {
                                    const lastKey = Object.keys(toolCallsMap).pop();
                                    idx = (lastKey !== undefined && !toolCallsMap[lastKey].function?.arguments) ? Number(lastKey) : Object.keys(toolCallsMap).length;
                                }

                                if (!toolCallsMap[idx]) {
                                    toolCallsMap[idx] = {
                                        id: tc.id || ("call_" + Math.random().toString(36).slice(2, 10)),
                                        type: tc.type || "function",
                                        function: {
                                            name: tc.function?.name || "",
                                            arguments: tc.function?.arguments || ""
                                        }
                                    };
                                } else {
                                    if (tc.id && !toolCallsMap[idx].id) toolCallsMap[idx].id = tc.id;
                                    // Prevent accidental concatenation of two distinct tool names into one
                                    let handledInNewIdx = false;
                                    if (tc.function?.name) {
                                        const currentName = toolCallsMap[idx].function.name;
                                        const knownTools = ["invoke_subagent", "task", "run_task", "manage_tasks", "write_todos", "ask_question", "ask_questions", "read_file", "write_file", "replace_file_content", "multi_replace_file_content", "list_dir", "grep_search", "web_search", "generate_image", "schedule", "idle"];
                                        if (currentName && knownTools.includes(currentName) && currentName !== tc.function.name) {
                                            const newIdx = Object.keys(toolCallsMap).length;
                                            toolCallsMap[newIdx] = {
                                                id: tc.id || ("call_" + Math.random().toString(36).slice(2, 10)),
                                                type: tc.type || "function",
                                                function: {
                                                    name: tc.function.name,
                                                    arguments: tc.function?.arguments || ""
                                                }
                                            };
                                            idx = newIdx;
                                            handledInNewIdx = true;
                                        } else if (currentName === tc.function.name || currentName.endsWith(tc.function.name)) {
                                            // Name is already set/duplicated in stream, do not duplicate
                                        } else {
                                            toolCallsMap[idx].function.name += tc.function.name;
                                        }
                                    }
                                    if (!handledInNewIdx && tc.function?.arguments) {
                                        const currentArgs = toolCallsMap[idx].function.arguments;
                                        const incomingArgs = tc.function.arguments;
                                        if (!currentArgs) {
                                            toolCallsMap[idx].function.arguments = incomingArgs;
                                        } else if (currentArgs === incomingArgs || currentArgs.endsWith(incomingArgs)) {
                                            // Duplicate args payload resent by provider, do not append
                                        } else {
                                            let currentIsJson = false;
                                            try {
                                                if (currentArgs.trim().startsWith("{") && currentArgs.trim().endsWith("}")) {
                                                    JSON.parse(currentArgs);
                                                    currentIsJson = true;
                                                }
                                            } catch (_) {}

                                            if (currentIsJson) {
                                                try {
                                                    if (incomingArgs.trim().startsWith("{") && incomingArgs.trim().endsWith("}")) {
                                                        JSON.parse(incomingArgs);
                                                        // Both are complete JSON objects; ignore duplicate resend
                                                    } else {
                                                        toolCallsMap[idx].function.arguments += incomingArgs;
                                                    }
                                                } catch (_) {
                                                    toolCallsMap[idx].function.arguments += incomingArgs;
                                                }
                                            } else {
                                                toolCallsMap[idx].function.arguments += incomingArgs;
                                            }
                                        }
                                    }
                                }
                                const sig = tc.thoughtSignature || tc.thought_signature || tc.function?.thoughtSignature || tc.function?.thought_signature;
                                if (sig) {
                                    toolCallsMap[idx].thoughtSignature = sig;
                                    toolCallsMap[idx].thought_signature = sig;
                                }

                                if (onToolChunk) {
                                    onToolChunk({
                                        index: idx,
                                        id: toolCallsMap[idx].id,
                                        name: toolCallsMap[idx].function.name,
                                        deltaName: tc.function?.name || "",
                                        deltaArgs: tc.function?.arguments || "",
                                        accumulatedArgs: toolCallsMap[idx].function.arguments
                                    });
                                }
                            }
                        }
                    } catch (_) {}
                }
            }
        } catch (streamErr) {
            disarmWatchdog();
            if (streamErr?.isProviderError) {
                throw streamErr;
            }
            const finalContent = accumulatedReasoning
                ? `<think>\n${accumulatedReasoning}\n</think>\n\n${accumulatedContent}`.trim()
                : accumulatedContent;
            const finalTools = Object.keys(toolCallsMap)
                .sort((a, b) => Number(a) - Number(b))
                .map(k => toolCallsMap[k])
                .filter(tc => Boolean(tc.function?.name));

            if (activeSignal?.aborted || (streamErr.name === "AbortError" && !isStalled && !streamController.signal.reason?.isStall)) {
                const err = new Error("Generation stopped by user");
                err.name = "AbortError";
                throw err;
            }

            if (isStalled || streamController.signal.reason?.isStall) {
                const timeoutSec = Math.round(currentTimeoutMs / 1000);
                throw new StreamStallError(`Stream connection stalled: no data received from server within ${timeoutSec}s window.`, {
                    partialText: finalContent,
                    partialContent: accumulatedContent,
                    accumulatedReasoning,
                    toolCalls: finalTools
                });
            }

            // Connection severed mid-stream
            throw new StreamDroppedError("Stream connection dropped mid-response.", {
                partialText: finalContent,
                partialContent: accumulatedContent,
                accumulatedReasoning,
                toolCalls: finalTools
            });
        } finally {
            disarmWatchdog();
            if (activeSignal) {
                activeSignal.removeEventListener("abort", onParentAbort);
            }
        }

        if (activeSignal?.aborted) {
            const err = new Error("Generation stopped by user");
            err.name = "AbortError";
            throw err;
        }

        if (isStalled || streamController.signal.reason?.isStall) {
            const finalContent = accumulatedReasoning
                ? `<think>\n${accumulatedReasoning}\n</think>\n\n${accumulatedContent}`.trim()
                : accumulatedContent;
            const finalTools = Object.keys(toolCallsMap)
                .sort((a, b) => Number(a) - Number(b))
                .map(k => toolCallsMap[k])
                .filter(tc => Boolean(tc.function?.name));

            const timeoutSec = Math.round(currentTimeoutMs / 1000);
            throw new StreamStallError(`Stream connection stalled: no data received from server within ${timeoutSec}s window.`, {
                partialText: finalContent,
                partialContent: accumulatedContent,
                accumulatedReasoning,
                toolCalls: finalTools
            });
        }

        const finalToolCalls = Object.keys(toolCallsMap)
            .sort((a, b) => Number(a) - Number(b))
            .map(k => {
                const tc = toolCallsMap[k];
                if (!tc || !tc.function) return tc;
                let name = String(tc.function.name || "").replace(/<[^>]+>/g, "").trim();
                // Clean repeated tokens e.g. "run_taskrun_task" -> "run_task"
                if (/^([a-zA-Z0-9_]+?)\1+$/.test(name)) {
                    const unrepeated = name.replace(/^([a-zA-Z0-9_]+?)\1+$/, "$1");
                    if (unrepeated) name = unrepeated;
                }
                const lower = name.toLowerCase();
                if (lower === "execute" || lower === "exec" || lower === "run_command" || lower === "execute_command" ||
                    lower === "terminal" || lower === "bash" || lower === "shell" || lower === "sh" || lower === "cmd" ||
                    lower === "read_task_command" || lower === "task_command") {
                    name = "run_task";
                } else if (lower === "view_file" || lower === "cat" || lower === "open_file" || lower === "get_file") {
                    name = "read_file";
                } else if (lower === "write_to_file" || lower === "create_file" || lower === "save_file") {
                    name = "write_file";
                } else if (lower === "edit_file" || lower === "replace_in_file" || lower === "str_replace" || lower === "search_and_replace") {
                    name = "replace_file_content";
                } else if (lower === "find_in_files" || lower === "grep" || lower === "search_files") {
                    name = "grep_search";
                } else if (lower === "glob" || lower === "ls" || lower === "dir") {
                    name = "list_dir";
                } else if (lower === "fetch_web_content" || lower === "web_fetch" || lower === "fetch_url" || lower === "curl" || lower === "scrape" || lower === "google_search" || lower === "search") {
                    name = "web_search";
                } else if (lower === "manage_task" || lower === "task_manager" || lower === "task_send_input" || lower === "task_kill" || lower === "task_stdout") {
                    name = "manage_tasks";
                } else if (lower === "wait") {
                    name = "idle";
                } else if (lower === "list_mcp_tools" || lower === "mcp_list" || lower === "mcp_tools") {
                    name = "list_mcp";
                } else if (lower === "call_mcp_tool" || lower === "mcp_call" || lower === "execute_mcp") {
                    name = "call_mcp";
                }
                tc.function.name = name;
                return tc;
            })
            .filter(tc => Boolean(tc.function?.name));

        const finalContent = accumulatedReasoning
            ? `<think>\n${accumulatedReasoning}\n</think>\n\n${accumulatedContent}`.trim()
            : accumulatedContent;

        return {
            message: {
                role: "assistant",
                content: finalContent,
                tool_calls: finalToolCalls.length > 0 ? finalToolCalls : undefined
            }
        };
    }

    const data = await res.json().catch(() => null);
    if (!data) {
        const err = new Error("Invalid or empty response from server.");
        err.statusCode = 502;
        throw err;
    }

    // Intercept if response contains an error payload even when HTTP status is 200
    if (data.error) {
        const cleanErr = cleanErrorMessage(data.error);
        const err = new Error(cleanErr);
        err.statusCode = data.status || 400;
        err.rawError = data.error;
        throw err;
    }

    // Intercept if response is not an actual response (no message content or tool calls)
    if (!data.message && !data.choices && !data.content) {
        const err = new Error("Model returned no message in response.");
        err.statusCode = 204;
        throw err;
    }

    return data;
}
