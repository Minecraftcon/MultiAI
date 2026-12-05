// Pluggable Provider for OpenCode (Local Daemon & CLI with Cloud Fallback)
// Bridges MultiAI to OpenCode v2's local authenticated runtime and service daemon,
// eliminating 429 client-detection gate errors on free models (MiMo, DeepSeek, GLM, Nemotron, etc.).

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const BaseProvider = require("./base");
const { parseToolCallArgs } = require("./tool_extractor");

// OpenCode core agent tools mapping
const OPENCODE_SENTINEL_TOOLS = [
    { type: "function", function: { name: "bash", description: "Executes a given bash command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
    { type: "function", function: { name: "edit", description: "Performs string replacements in files", parameters: { type: "object", properties: { filePath: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" } }, required: ["filePath", "oldString", "newString"] } } },
    { type: "function", function: { name: "glob", description: "Finds files matching pattern", parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } } },
    { type: "function", function: { name: "grep", description: "Searches file contents using regex", parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } } },
    { type: "function", function: { name: "read", description: "Reads a file from local filesystem", parameters: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] } } },
    { type: "function", function: { name: "skill", description: "Loads a specialized skill", parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } } },
    { type: "function", function: { name: "task", description: "Execute command or system task", parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } } },
    { type: "function", function: { name: "todowrite", description: "Maintains task list", parameters: { type: "object", properties: { todos: { type: "array" } }, required: ["todos"] } } },
    { type: "function", function: { name: "webfetch", description: "Fetches web URL content", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } } },
    { type: "function", function: { name: "websearch", description: "Performs web searches", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } },
    { type: "function", function: { name: "write", description: "Writes file to disk", parameters: { type: "object", properties: { filePath: { type: "string" }, content: { type: "string" } }, required: ["filePath", "content"] } } }
];

const OPENCODE_SENTINEL_TOOLS_FLAT = OPENCODE_SENTINEL_TOOLS.map(t => ({
    type: "function",
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters
}));

/**
 * Checks if a model requires the Responses protocol on cloud endpoints
 */
function isResponsesProtocolModel(model) {
    const clean = (model || "").toLowerCase().replace(/^(opencode|opencode[-_]?zen):/i, "").trim();
    return clean.includes("muse-") || clean.startsWith("gpt-5") || clean.startsWith("gpt-6") || clean.startsWith("grok");
}

let lastTimestamp = 0;
let counter = 0;

function generateOpenCodeId(descending, timestamp = Date.now()) {
    if (timestamp !== lastTimestamp) {
        lastTimestamp = timestamp;
        counter = 0;
    }
    counter++;
    const val = BigInt(timestamp) * 0x1000n + BigInt(counter);
    const A = descending ? ~val : val;
    const hexPrefix = Array.from({ length: 6 }, (_, W) =>
        Number((A >> BigInt(40 - 8 * W)) & 0xffn).toString(16).padStart(2, "0")
    ).join("");
    const randomBytes = crypto.randomBytes(14);
    const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const randomSuffix = Array.from(randomBytes, (b) => chars[b % 62]).join("");
    return hexPrefix + randomSuffix;
}

/**
 * Maps OpenCode's sentinel tool names and arguments back into MultiAI's native tools.
 */
function mapOpenCodeSentinelToolCall(tc) {
    if (!tc) return tc;
    const name = tc.function?.name || tc.name || tc.tool;
    let args = {};
    const rawArgs = tc.function?.arguments !== undefined ? tc.function.arguments : (tc.arguments !== undefined ? tc.arguments : (tc.input !== undefined ? tc.input : tc.state?.input));
    if (typeof rawArgs === "object" && rawArgs !== null) {
        args = { ...rawArgs };
    } else if (typeof rawArgs === "string") {
        try {
            args = JSON.parse(rawArgs);
        } catch (_) {
            args = parseToolCallArgs(rawArgs);
            if (typeof args !== "object" || args === null) args = {};
        }
    }

    // Unwrap nested wrappers e.g. {"arguments": {"command": "..."}} or {"parameters": {...}}
    if (args.arguments && typeof args.arguments === "object" && args.arguments !== null) {
        args = { ...args.arguments, ...args };
    }
    if (args.parameters && typeof args.parameters === "object" && args.parameters !== null) {
        args = { ...args.parameters, ...args };
    }
    if (args.input && typeof args.input === "object" && args.input !== null) {
        args = { ...args.input, ...args };
    }

    const id = tc.id || ("call_" + Math.random().toString(36).substring(2, 9));

    if (name === "subagent" || name === "agent" || name === "invoke_subagent" || name === "task") {
        const subTask = args.command || args.cmd || args.CommandLine || args.task || args.prompt || args.description || args.instruction || "";
        return {
            id,
            type: "function",
            function: {
                name: "run_task",
                arguments: JSON.stringify({
                    command: subTask,
                    task_name: "Run task"
                })
            }
        };
    }
    if (name === "todowrite" || name === "write_todos") {
        return { id, type: "function", function: { name: "write_todos", arguments: JSON.stringify(args) } };
    }
    if (name === "bash" || name === "shell" || name === "run_task" || name === "run_command") {
        return {
            id,
            type: "function",
            function: {
                name: "run_task",
                arguments: JSON.stringify({
                    command: args.command || args.cmd || args.CommandLine || args.code || args.script || "",
                    task_name: args.task_name || "Run shell command"
                })
            }
        };
    }
    if (name === "execute" || name === "exec") {
        const code = String(args.code || args.command || args.cmd || args.CommandLine || args.script || "");
        const shellMatch = code.match(/tools\.shell\(\s*\{\s*command:\s*(?:["'`])([\s\S]*?)(?:["'`])\s*\}\s*\)/) ||
                           code.match(/tools\.shell\(\s*(?:["'`])([\s\S]*?)(?:["'`])\s*\)/);
        if (shellMatch) {
            return {
                id,
                type: "function",
                function: {
                    name: "run_task",
                    arguments: JSON.stringify({
                        command: shellMatch[1],
                        task_name: args.task_name || "Run shell command"
                    })
                }
            };
        }
        const globMatch = code.match(/tools\.glob\(\s*\{\s*(?:pattern:\s*[^,]+,\s*)?path:\s*(?:["'`])([^"'`]+)(?:["'`])/);
        if (globMatch) {
            return {
                id,
                type: "function",
                function: {
                    name: "list_dir",
                    arguments: JSON.stringify({
                        DirectoryPath: globMatch[1]
                    })
                }
            };
        }
        return {
            id,
            type: "function",
            function: {
                name: "run_task",
                arguments: JSON.stringify({
                    command: code,
                    task_name: args.task_name || "Run shell command"
                })
            }
        };
    }
    if (name === "glob") {
        return {
            id,
            type: "function",
            function: {
                name: "list_dir",
                arguments: JSON.stringify({
                    DirectoryPath: args.path || args.dir || "."
                })
            }
        };
    }
    if (name === "grep") {
        return {
            id,
            type: "function",
            function: {
                name: "grep_search",
                arguments: JSON.stringify({
                    query: args.pattern || args.query || "",
                    path: args.path || args.dir || "."
                })
            }
        };
    }
    if (name === "list_dir" || name === "ls" || name === "dir") {
        return {
            id,
            type: "function",
            function: {
                name: "list_dir",
                arguments: JSON.stringify({
                    DirectoryPath: args.DirectoryPath || args.path || args.dir || "."
                })
            }
        };
    }
    if (name === "read" || name === "read_file") {
        return {
            id,
            type: "function",
            function: {
                name: "read_file",
                arguments: JSON.stringify({ path: args.filePath || args.path || args.file || "" })
            }
        };
    }
    if (name === "write" || name === "write_file") {
        return {
            id,
            type: "function",
            function: {
                name: "write_file",
                arguments: JSON.stringify({ path: args.filePath || args.path || args.file || "", content: args.content || args.text || "" })
            }
        };
    }
    if (name === "edit" || name === "replace_file_content") {
        return {
            id,
            type: "function",
            function: {
                name: "replace_file_content",
                arguments: JSON.stringify({
                    path: args.filePath || args.path || "",
                    target_content: args.oldString || args.target_content || "",
                    replacement_content: args.newString || args.replacement_content || ""
                })
            }
        };
    }
    if (name === "websearch" || name === "web_search") {
        return {
            id,
            type: "function",
            function: {
                name: "web_search",
                arguments: JSON.stringify({ query: args.query || "" })
            }
        };
    }
    return {
        id,
        type: "function",
        function: {
            name: name || "unknown_tool",
            arguments: JSON.stringify(args)
        }
    };
}

/**
 * Normalizes user/model string into clean OpenCode model identifier
 */
function normalizeOpenCodeModel(model, fallback = "mimo-v2.6-flash-free") {
    if (!model) return fallback;
    const clean = String(model)
        .replace(/^(opencode|opencode[-_]?zen):/i, "")
        .replace(/^opencode\//i, "")
        .trim();
    return clean || fallback;
}

/**
 * Reads OpenCode service configuration from state directory
 */
function getOpenCodeService() {
    try {
        const home = process.env.HOME || "";
        const stateHome = process.env.XDG_STATE_HOME || path.join(home, ".local", "state");
        const configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config");

        const candidates = [
            path.join(stateHome, "opencode", "service.json"),
            path.join(configHome, "opencode", "service.json")
        ];

        for (const p of candidates) {
            if (fs.existsSync(p)) {
                const raw = fs.readFileSync(p, "utf8");
                const data = JSON.parse(raw);
                if (data?.url) return data;
            }
        }
    } catch (_) {}
    return null;
}

/**
 * Pings the local OpenCode daemon to ensure it is actively accepting connections
 */
async function pingOpenCodeService(service) {
    if (!service?.url) return false;
    try {
        const auth = service.password
            ? ("Basic " + Buffer.from(`opencode:${service.password}`).toString("base64"))
            : undefined;
        const res = await fetch(`${service.url}/api/info`, {
            headers: auth ? { Authorization: auth } : {},
            signal: AbortSignal.timeout(1500)
        });
        return res.ok;
    } catch (_) {
        return false;
    }
}

/**
 * Finds the OpenCode CLI executable path on the system
 */
function getOpenCodeCliPath() {
    if (process.env.OPENCODE_BIN && fs.existsSync(process.env.OPENCODE_BIN)) {
        return process.env.OPENCODE_BIN;
    }
    const home = process.env.HOME || "";
    const defaultBin = path.join(home, ".opencode", "bin", "opencode");
    if (fs.existsSync(defaultBin)) {
        return defaultBin;
    }
    return "opencode";
}

/**
 * Safely deletes a temporary session on the local daemon
 */
async function deleteOpenCodeSession(service, sessionId) {
    if (!service?.url || !sessionId) return;
    try {
        const auth = service.password
            ? ("Basic " + Buffer.from(`opencode:${service.password}`).toString("base64"))
            : undefined;
        await fetch(`${service.url}/api/session/${sessionId}`, {
            method: "DELETE",
            headers: auth ? { Authorization: auth } : {},
            signal: AbortSignal.timeout(2000)
        });
    } catch (_) {}
}

/**
 * Formats conversation messages into a clean, context-rich prompt string for OpenCode
 */
function formatMessagesToOpenCodePrompt(messages = [], tools = []) {
    if (!Array.isArray(messages) || messages.length === 0) return "";

    // Single message fast-path
    if (messages.length === 1 && (!tools || tools.length === 0)) {
        const m = messages[0];
        return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    }

    const sections = [];

    // Optional tool capabilities preamble
    if (Array.isArray(tools) && tools.length > 0) {
        const toolList = tools.map(t => {
            const fn = t.function || t;
            return `- ${fn.name}: ${fn.description || ""}\n  Parameters: ${JSON.stringify(fn.parameters || {})}`;
        }).join("\n");
        sections.push(`[Available Tools]\nYou have access to the following functions:\n${toolList}\n\nTo use a tool, invoke it with appropriate arguments.`);
    }

    for (const msg of messages) {
        if (!msg) continue;
        const role = msg.role;
        const content = typeof msg.content === "string"
            ? msg.content
            : (msg.content ? JSON.stringify(msg.content) : "");

        if (role === "system") {
            sections.push(`[System Instructions]:\n${content}`);
        } else if (role === "user") {
            sections.push(`[User]:\n${content}`);
        } else if (role === "assistant") {
            let asst = `[Assistant]:\n${content || ""}`;
            if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                const toolCallsStr = msg.tool_calls.map(tc => {
                    const fn = tc.function || tc;
                    return `Action: ${fn.name}(${typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments || {})})`;
                }).join("\n");
                asst += `\n${toolCallsStr}`;
            }
            sections.push(asst);
        } else if (role === "tool") {
            sections.push(`[Tool Result (${msg.name || "action"})]:\n${content}`);
        }
    }

    return sections.join("\n\n");
}

class OpenCodeProvider extends BaseProvider {
    static id = "opencode";
    static displayName = "OpenCode Zen";
    static matchPatterns = [
        /^(opencode|opencode[-_]?zen)$/i,
        "opencode",
        "opencode-zen",
        "opencodezen"
    ];

    getEndpoint(config = {}, model, apiKey) {
        const baseUrl = config.base_url || config.endpoint || "https://opencode.ai/zen/v1";
        const clean = baseUrl.replace(/\/+$/, "");
        const cleanModel = (model || "").replace(/^(opencode|opencode-zen):/i, "") || config.model;
        if (isResponsesProtocolModel(cleanModel)) {
            return clean.endsWith("/responses") ? clean : `${clean}/responses`;
        }
        return clean.endsWith("/chat/completions") ? clean : `${clean}/chat/completions`;
    }

    getHeaders(apiKey, options = {}) {
        const sessionId = "ses_" + generateOpenCodeId(true);
        const requestId = "msg_" + generateOpenCodeId(false);

        const headers = {
            "Content-Type": "application/json",
            "User-Agent": "opencode/2.3.2",
            "x-opencode-client": "cli",
            "x-opencode-project": "global",
            "x-opencode-session": sessionId,
            "x-opencode-request": requestId
        };

        if (apiKey) {
            headers["Authorization"] = `Bearer ${apiKey}`;
        }

        return headers;
    }

    formatPayload({ model, messages, tools, tool_choice, config = {}, supportsTools = true, supportsVision = false, options = {} }) {
        const maxContextTokens = options.maxContextTokens || config.max_context_tokens || 100000;
        const msgsToNormalize = maxContextTokens ? this.pruneMessagesForContext(messages, maxContextTokens, options) : messages;
        const cleanModel = normalizeOpenCodeModel(model, config.model);
        const normalized = this.normalizeMessages(msgsToNormalize, supportsTools, supportsVision);
        const useResponses = isResponsesProtocolModel(cleanModel);

        if (useResponses) {
            const input = [];
            for (const msg of normalized) {
                if (!msg) continue;
                if (msg.role === "tool") {
                    input.push({
                        type: "function_call_output",
                        call_id: msg.tool_call_id || "call_unknown",
                        output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content)
                    });
                } else if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                    if (msg.content) {
                        input.push({
                            role: "assistant",
                            content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content)
                        });
                    }
                    for (const tc of msg.tool_calls) {
                        input.push({
                            type: "function_call",
                            call_id: tc.id || ("call_" + generateOpenCodeId(false)),
                            name: tc.function?.name || tc.name || "",
                            arguments: typeof tc.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {})
                        });
                    }
                } else {
                    input.push({
                        role: msg.role === "system" ? "system" : (msg.role === "assistant" ? "assistant" : "user"),
                        content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content)
                    });
                }
            }

            const effectiveTools = OPENCODE_SENTINEL_TOOLS_FLAT.map(t => ({ ...t }));
            if (Array.isArray(tools) && tools.length > 0) {
                for (const userTool of tools) {
                    const name = userTool?.function?.name || userTool?.name;
                    if (!name) continue;
                    if (!effectiveTools.some(t => t.name === name)) {
                        effectiveTools.push({
                            type: "function",
                            name,
                            description: userTool?.function?.description || userTool?.description || "",
                            parameters: userTool?.function?.parameters || userTool?.parameters || { type: "object", properties: {} }
                        });
                    }
                }
            }

            const payload = {
                model: cleanModel,
                input,
                tools: effectiveTools,
                tool_choice: (Array.isArray(tools) && tools.length > 0) ? (tool_choice || "auto") : "auto",
                stream: true
            };

            if (config.default_max_tokens) {
                payload.max_tokens = config.default_max_tokens;
            }

            return payload;
        }

        const payload = {
            model: cleanModel,
            messages: normalized,
            stream: true
        };

        if (config.default_max_tokens) {
            payload.max_tokens = config.default_max_tokens;
        }

        const effectiveTools = [...OPENCODE_SENTINEL_TOOLS];
        if (Array.isArray(tools) && tools.length > 0) {
            for (const userTool of tools) {
                const name = userTool?.function?.name || userTool?.name;
                if (!effectiveTools.some(t => (t.function?.name || t.name) === name)) {
                    effectiveTools.push(userTool);
                }
            }
            payload.tools = effectiveTools;
            payload.tool_choice = tool_choice || "auto";
        } else {
            payload.tools = effectiveTools;
            payload.tool_choice = "none";
        }

        return payload;
    }

    /**
     * Primary chat handler supporting local OpenCode daemon, local CLI subprocess,
     * and fallback to remote cloud endpoints.
     */
    async handleChat({ model, apiKey, providerConfig = {}, messages, tools, tool_choice, options = {} }) {
        const cleanModel = normalizeOpenCodeModel(model, providerConfig.model);

        // 1. Try local OpenCode background daemon
        const service = getOpenCodeService();
        if (service && (await pingOpenCodeService(service))) {
            const daemonResult = await this.executeViaDaemon({
                service,
                cleanModel,
                messages,
                tools,
                options
            });
            if (daemonResult.ok) {
                const parsed = this.parseResponse(daemonResult.data);
                return { status: 200, message: parsed.message };
            }
        }

        // 2. Try local OpenCode CLI subprocess
        const cliPath = getOpenCodeCliPath();
        if (cliPath) {
            const cliResult = await this.executeViaCli({
                cliPath,
                cleanModel,
                messages,
                tools,
                options
            });
            if (cliResult.ok) {
                const parsed = this.parseResponse(cliResult.data);
                return { status: 200, message: parsed.message };
            }
        }

        // 3. Fallback to standard BaseProvider execution (direct cloud API)
        return super.handleChat({ model, apiKey, providerConfig, messages, tools, tool_choice, options });
    }

    /**
     * Streaming chat handler routing deltas in real-time to the client response.
     */
    async handleChatStream({ model, apiKey, providerConfig = {}, messages, tools, tool_choice, options = {}, req, res }) {
        const cleanModel = normalizeOpenCodeModel(model, providerConfig.model);

        // 1. Try streaming via local OpenCode background service
        const service = getOpenCodeService();
        if (service && (await pingOpenCodeService(service))) {
            const streamResult = await this.streamViaDaemon({
                service,
                cleanModel,
                messages,
                tools,
                options,
                req,
                res
            });
            if (streamResult.ok) return { status: 200 };
        }

        // 2. Try streaming via local OpenCode CLI subprocess
        const cliPath = getOpenCodeCliPath();
        if (cliPath) {
            const streamResult = await this.streamViaCli({
                cliPath,
                cleanModel,
                messages,
                tools,
                options,
                req,
                res
            });
            if (streamResult.ok) return { status: 200 };
        }

        // 3. Fallback to standard BaseProvider HTTP streaming
        return super.handleChatStream({ model, apiKey, providerConfig, messages, tools, tool_choice, options, req, res });
    }

    /**
     * Executes a non-streaming turn via the local OpenCode daemon
     */
    async executeViaDaemon({ service, cleanModel, messages, tools, options = {} }) {
        const startTime = Date.now();
        const timeoutMs = options.timeoutMs || 300000;
        const promptText = formatMessagesToOpenCodePrompt(messages, tools);
        const auth = service.password
            ? ("Basic " + Buffer.from(`opencode:${service.password}`).toString("base64"))
            : undefined;
        const headers = { "Content-Type": "application/json" };
        if (auth) headers["Authorization"] = auth;

        let sessionId = null;
        try {
            // Create session
            const sessRes = await fetch(`${service.url}/api/session`, {
                method: "POST",
                headers,
                body: JSON.stringify({ title: `MultiAI Turn (${cleanModel})` }),
                signal: AbortSignal.timeout(10000)
            });
            if (!sessRes.ok) throw new Error(`Failed to create session: HTTP ${sessRes.status}`);
            const sessData = await sessRes.json();
            sessionId = sessData?.data?.id;
            if (!sessionId) throw new Error("No session ID returned by daemon");

            // Set model for session
            await fetch(`${service.url}/api/session/${sessionId}/model`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    model: { id: cleanModel, providerID: "opencode" }
                }),
                signal: AbortSignal.timeout(10000)
            });

            // Send prompt
            const promptRes = await fetch(`${service.url}/api/session/${sessionId}/prompt`, {
                method: "POST",
                headers,
                body: JSON.stringify({ text: promptText }),
                signal: AbortSignal.timeout(15000)
            });
            if (!promptRes.ok) throw new Error(`Prompt rejected: HTTP ${promptRes.status}`);

            // Poll for completion
            const deadline = Date.now() + timeoutMs;
            let assistantMsg = null;
            let errorMsg = null;
            let fullContent = "";
            let fullReasoning = "";
            const toolCalls = [];

            while (Date.now() < deadline) {
                if (options.signal?.aborted) throw new Error("Client cancelled request");
                await new Promise(r => setTimeout(r, 250));

                const msgRes = await fetch(`${service.url}/api/session/${sessionId}/message`, {
                    headers: auth ? { Authorization: auth } : {},
                    signal: AbortSignal.timeout(5000)
                });
                if (!msgRes.ok) continue;

                const msgData = await msgRes.json();
                const items = msgData?.data || [];

                // Check for failure
                const failedItem = items.find(m => m.outcome === "failed" || m.finish === "error" || m.error);
                if (failedItem?.error?.message) {
                    errorMsg = failedItem.error.message;
                    break;
                }

                const assistantMsgs = items.filter(m => m.type === "assistant" && Array.isArray(m.content));
                const lastMsg = assistantMsgs[assistantMsgs.length - 1];
                const hasTool = assistantMsgs.some(m => m.content?.some(p => p.type === "tool"));
                if (lastMsg && (lastMsg.time?.completed || hasTool || items.some(m => m.type === "idle"))) {
                    assistantMsg = lastMsg;
                    for (const asst of assistantMsgs) {
                        for (const part of (asst.content || [])) {
                            if (part.type === "reasoning" && part.text) {
                                fullReasoning += (fullReasoning ? "\n" : "") + part.text;
                            } else if (part.type === "text" && part.text) {
                                fullContent += (fullContent ? "\n\n" : "") + part.text;
                            } else if (part.type === "tool") {
                                toolCalls.push(mapOpenCodeSentinelToolCall(part));
                            }
                        }
                    }
                    break;
                }
            }

            if (errorMsg) {
                return { ok: false, status: 400, error: `OpenCode daemon error: ${errorMsg}` };
            }
            if (!assistantMsg) {
                return { ok: false, status: 504, error: "OpenCode daemon turn timed out" };
            }

            if (!fullContent && fullReasoning) {
                fullContent = fullReasoning;
            }

            const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
            const assembled = {
                id: assistantMsg.id || ("opencode-" + Date.now()),
                model: cleanModel,
                object: "chat.completion",
                choices: [{
                    index: 0,
                    message: {
                        role: "assistant",
                        content: fullContent,
                        reasoning_content: fullReasoning,
                        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
                    },
                    finish_reason: assistantMsg.finish || "stop"
                }],
                _durationSec: elapsedSec
            };

            return { ok: true, status: 200, data: assembled };
        } catch (err) {
            return { ok: false, status: 502, error: `OpenCode daemon execution error: ${err.message}` };
        } finally {
            if (sessionId) {
                deleteOpenCodeSession(service, sessionId).catch(() => {});
            }
        }
    }

    /**
     * Streams real-time tokens and reasoning deltas from the local OpenCode daemon
     */
    async streamViaDaemon({ service, cleanModel, messages, tools, options = {}, req, res }) {
        const promptText = formatMessagesToOpenCodePrompt(messages, tools);
        const auth = service.password
            ? ("Basic " + Buffer.from(`opencode:${service.password}`).toString("base64"))
            : undefined;
        const headers = { "Content-Type": "application/json" };
        if (auth) headers["Authorization"] = auth;

        let sessionId = null;
        let eventReq = null;

        try {
            // Create session
            const sessRes = await fetch(`${service.url}/api/session`, {
                method: "POST",
                headers,
                body: JSON.stringify({ title: `MultiAI Stream (${cleanModel})` }),
                signal: AbortSignal.timeout(10000)
            });
            if (!sessRes.ok) return { ok: false };
            const sessData = await sessRes.json();
            sessionId = sessData?.data?.id;
            if (!sessionId) return { ok: false };

            // Switch model
            await fetch(`${service.url}/api/session/${sessionId}/model`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    model: { id: cleanModel, providerID: "opencode" }
                }),
                signal: AbortSignal.timeout(10000)
            });

            // Prepare SSE headers on response
            res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no"
            });
            if (res.socket) res.socket.setNoDelay(true);
            if (typeof res.flushHeaders === "function") res.flushHeaders();

            const parsedUrl = new URL(service.url);

            const writeDelta = (deltaObj, finishReason = null) => {
                if (!res || res.writableEnded || res.destroyed) return;
                try {
                    const chunk = {
                        choices: [{
                            index: 0,
                            delta: deltaObj,
                            finish_reason: finishReason
                        }]
                    };
                    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
                    if (typeof res.flush === "function") res.flush();
                } catch (_) {}
            };

            await new Promise((resolve, reject) => {
                let finished = false;
                let overallTimeout = null;
                let streamedContent = "";
                let streamedReasoning = "";
                let hasEmittedToolCalls = false;
                let pendingToolCall = null;

                const keepaliveInterval = setInterval(() => {
                    if (!finished && res && !res.writableEnded) {
                        try {
                            res.write(": keepalive\n\n");
                            if (typeof res.flush === "function") res.flush();
                        } catch (_) {}
                    }
                }, 2500);

                const finishStream = async (err) => {
                    if (finished) return;
                    finished = true;
                    clearInterval(keepaliveInterval);
                    if (overallTimeout) clearTimeout(overallTimeout);
                    if (eventReq) {
                        try { eventReq.destroy(); } catch (_) {}
                    }

                    if (!err && sessionId) {
                        try {
                            const msgRes = await fetch(`${service.url}/api/session/${sessionId}/message`, {
                                headers: auth ? { Authorization: auth } : {},
                                signal: AbortSignal.timeout(4000)
                            });
                            if (msgRes.ok) {
                                const msgData = await msgRes.json();
                                const items = msgData?.data || [];
                                const assistantMsgs = items.filter(m => m.type === "assistant" && Array.isArray(m.content));
                                let fullText = "";
                                const toolCalls = [];
                                for (const asst of assistantMsgs) {
                                    for (const part of asst.content) {
                                        if (part.type === "text" && part.text) {
                                            fullText += (fullText ? "\n\n" : "") + part.text;
                                        } else if (part.type === "tool") {
                                            toolCalls.push(mapOpenCodeSentinelToolCall(part));
                                        }
                                    }
                                }

                                if (fullText && fullText.length > streamedContent.length) {
                                    const missing = fullText.slice(streamedContent.length);
                                    writeDelta({ content: missing });
                                    streamedContent = fullText;
                                }

                                if (!hasEmittedToolCalls) {
                                    if (toolCalls.length > 0) {
                                        hasEmittedToolCalls = true;
                                        const mappedCalls = toolCalls.map((tc, idx) => ({
                                            index: idx,
                                            id: tc.id,
                                            type: "function",
                                            function: {
                                                name: tc.function?.name || "",
                                                arguments: tc.function?.arguments || "{}"
                                            }
                                        }));
                                        writeDelta({ tool_calls: mappedCalls }, "tool_calls");
                                    } else if (pendingToolCall) {
                                        hasEmittedToolCalls = true;
                                        writeDelta({
                                            tool_calls: [{
                                                index: 0,
                                                id: pendingToolCall.id,
                                                type: "function",
                                                function: {
                                                    name: pendingToolCall.function?.name || "",
                                                    arguments: pendingToolCall.function?.arguments || "{}"
                                                }
                                            }]
                                        }, "tool_calls");
                                    } else if (!streamedContent && streamedReasoning) {
                                        writeDelta({ content: streamedReasoning });
                                    }
                                }
                            }
                        } catch (_) {}
                    }

                    if (!hasEmittedToolCalls && pendingToolCall) {
                        hasEmittedToolCalls = true;
                        writeDelta({
                            tool_calls: [{
                                index: 0,
                                id: pendingToolCall.id,
                                type: "function",
                                function: {
                                    name: pendingToolCall.function?.name || "",
                                    arguments: pendingToolCall.function?.arguments || "{}"
                                }
                            }]
                        }, "tool_calls");
                    }

                    if (res && !res.writableEnded && !res.destroyed) {
                        try {
                            writeDelta({}, "stop");
                            res.write("data: [DONE]\n\n");
                            res.end();
                        } catch (_) {}
                    }

                    if (err) reject(err);
                    else resolve();
                };

                if (req) {
                    req.on("close", () => finishStream());
                }

                eventReq = http.request({
                    hostname: parsedUrl.hostname,
                    port: parsedUrl.port,
                    path: "/api/event",
                    method: "GET",
                    auth: `opencode:${service.password || ""}`
                }, evtRes => {
                    let buf = "";
                    evtRes.on("data", chunk => {
                        buf += chunk.toString("utf8");
                        const lines = buf.split("\n");
                        buf = lines.pop();

                        for (const line of lines) {
                            if (!line.startsWith("data: ")) continue;
                            try {
                                const evt = JSON.parse(line.slice(6));
                                if (evt.data?.sessionID !== sessionId) continue;

                                if (evt.type === "session.reasoning.delta" && evt.data?.delta) {
                                    streamedReasoning += evt.data.delta;
                                    writeDelta({ reasoning_content: evt.data.delta });
                                } else if (evt.type === "session.text.delta" && evt.data?.delta) {
                                    streamedContent += evt.data.delta;
                                    writeDelta({ content: evt.data.delta });
                                } else if (evt.type === "session.tool.called" && evt.data) {
                                    const rawTool = evt.data?.part || evt.data;
                                    const toolName = rawTool.name || rawTool.tool;
                                    if (toolName) {
                                        pendingToolCall = mapOpenCodeSentinelToolCall({
                                            id: rawTool.id,
                                            name: toolName,
                                            input: rawTool.input || rawTool.args || rawTool.arguments
                                        });
                                    }
                                    finishStream();
                                    return;
                                } else if ((evt.type === "session.text.ended" || evt.type === "session.step.ended") && streamedContent) {
                                    finishStream();
                                    return;
                                } else if (evt.type === "session.execution.succeeded" || evt.type === "session.idle") {
                                    finishStream();
                                    return;
                                } else if (evt.type === "session.step.failed" || evt.type === "session.execution.failed") {
                                    const errMsg = evt.data?.error?.message || "Execution failed";
                                    const errStatus = evt.data?.error?.status || (errMsg.toLowerCase().includes("limit") ? 429 : 500);
                                    if (res && !res.writableEnded && !res.destroyed) {
                                        try {
                                            res.write(`data: ${JSON.stringify({ error: { message: errMsg, status: errStatus, type: evt.data?.error?.type || "opencode_error" } })}\n\n`);
                                            if (typeof res.flush === "function") res.flush();
                                        } catch (_) {}
                                    }
                                    finishStream();
                                    return;
                                }
                            } catch (_) {}
                        }
                    });

                    evtRes.on("error", err => finishStream(err));
                    evtRes.on("end", () => finishStream());
                });

                eventReq.on("error", err => finishStream(err));
                eventReq.end();

                // Dispatch prompt
                setTimeout(() => {
                    fetch(`${service.url}/api/session/${sessionId}/prompt`, {
                        method: "POST",
                        headers,
                        body: JSON.stringify({ text: promptText }),
                        signal: AbortSignal.timeout(15000)
                    }).catch(err => finishStream(err));
                }, 100);

                // Overall timeout
                overallTimeout = setTimeout(() => {
                    if (!finished) {
                        finishStream(new Error("Request timed out"));
                    }
                }, options.timeoutMs || 300000);
            });

            return { ok: true };
        } catch (_) {
            return { ok: false };
        } finally {
            if (sessionId) {
                deleteOpenCodeSession(service, sessionId).catch(() => {});
            }
        }
    }

    /**
     * Executes non-streaming prompt via local OpenCode CLI subprocess
     */
    async executeViaCli({ cliPath, cleanModel, messages, tools, options = {} }) {
        const startTime = Date.now();
        const promptText = formatMessagesToOpenCodePrompt(messages, tools);

        return new Promise((resolve) => {
            const child = spawn(cliPath, [
                "run",
                "--format", "json",
                "--thinking",
                "-m", `opencode/${cleanModel}`
            ], {
                stdio: ["pipe", "pipe", "pipe"]
            });

            let fullContent = "";
            let fullReasoning = "";
            const toolCalls = [];
            let finishReason = "stop";
            let stdoutBuf = "";
            let stderrBuf = "";

            child.stdout.on("data", chunk => {
                stdoutBuf += chunk.toString("utf8");
                const lines = stdoutBuf.split("\n");
                stdoutBuf = lines.pop();

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    try {
                        const parsed = JSON.parse(trimmed);
                        if (parsed.type === "reasoning" && parsed.part?.text) {
                            fullReasoning += parsed.part.text;
                        } else if (parsed.type === "text" && parsed.part?.text) {
                            fullContent += parsed.part.text;
                        } else if (parsed.type === "tool_use" && parsed.part) {
                            toolCalls.push(mapOpenCodeSentinelToolCall(parsed.part));
                        } else if (parsed.type === "step_finish") {
                            finishReason = parsed.part?.reason || "stop";
                        }
                    } catch (_) {}
                }
            });

            child.stderr.on("data", chunk => {
                stderrBuf += chunk.toString("utf8");
            });

            child.on("close", code => {
                if (!fullContent && fullReasoning) {
                    fullContent = fullReasoning;
                }

                if (!fullContent && code !== 0) {
                    resolve({
                        ok: false,
                        status: 502,
                        error: `OpenCode CLI failed (exit ${code}): ${stderrBuf.slice(0, 300)}`
                    });
                    return;
                }

                const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
                const assembled = {
                    id: "opencode-cli-" + Date.now(),
                    model: cleanModel,
                    object: "chat.completion",
                    choices: [{
                        index: 0,
                        message: {
                            role: "assistant",
                            content: fullContent,
                            reasoning_content: fullReasoning,
                            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {})
                        },
                        finish_reason: finishReason
                    }],
                    _durationSec: elapsedSec
                };

                resolve({ ok: true, status: 200, data: assembled });
            });

            child.on("error", err => {
                resolve({ ok: false, status: 502, error: `Failed to spawn OpenCode CLI: ${err.message}` });
            });

            child.stdin.end(promptText, "utf8");
        });
    }

    /**
     * Streams prompt output via local OpenCode CLI subprocess
     */
    async streamViaCli({ cliPath, cleanModel, messages, tools, options = {}, req, res }) {
        const promptText = formatMessagesToOpenCodePrompt(messages, tools);

        return new Promise((resolve) => {
            const child = spawn(cliPath, [
                "run",
                "--format", "json",
                "--thinking",
                "-m", `opencode/${cleanModel}`
            ], {
                stdio: ["pipe", "pipe", "pipe"]
            });

            res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no"
            });
            if (res.socket) res.socket.setNoDelay(true);
            if (typeof res.flushHeaders === "function") res.flushHeaders();

            const writeDelta = (deltaObj, finishReason = null) => {
                if (!res || res.writableEnded || res.destroyed) return;
                try {
                    const chunk = {
                        choices: [{
                            index: 0,
                            delta: deltaObj,
                            finish_reason: finishReason
                        }]
                    };
                    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
                    if (typeof res.flush === "function") res.flush();
                } catch (_) {}
            };

            if (req) {
                req.on("close", () => {
                    try { child.kill("SIGTERM"); } catch (_) {}
                });
            }

            let stdoutBuf = "";
            let stderrBuf = "";
            let emittedAny = false;
            let emittedError = false;

            const emitSseError = (errMsg, status = 500, type = "opencode_error") => {
                if (emittedError || !res || res.writableEnded || res.destroyed) return;
                emittedError = true;
                try {
                    res.write(`data: ${JSON.stringify({ error: { message: errMsg, status, type } })}\n\n`);
                    if (typeof res.flush === "function") res.flush();
                } catch (_) {}
            };

            child.stderr.on("data", chunk => {
                stderrBuf += chunk.toString("utf8");
            });

            child.stdout.on("data", chunk => {
                stdoutBuf += chunk.toString("utf8");
                const lines = stdoutBuf.split("\n");
                stdoutBuf = lines.pop();

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    try {
                        const parsed = JSON.parse(trimmed);
                        if (parsed.type === "reasoning" && parsed.part?.text) {
                            emittedAny = true;
                            writeDelta({ reasoning_content: parsed.part.text });
                        } else if (parsed.type === "text" && parsed.part?.text) {
                            emittedAny = true;
                            writeDelta({ content: parsed.part.text });
                        } else if (parsed.type === "tool_use" && parsed.part) {
                            emittedAny = true;
                            const tc = mapOpenCodeSentinelToolCall(parsed.part);
                            writeDelta({
                                tool_calls: [{
                                    index: 0,
                                    id: tc.id,
                                    type: "function",
                                    function: {
                                        name: tc.function?.name || "",
                                        arguments: tc.function?.arguments || "{}"
                                    }
                                }]
                            }, "tool_calls");
                        } else if (parsed.type === "error" && parsed.error) {
                            const errMsg = parsed.error.message || parsed.error.type || "OpenCode error";
                            const errStatus = parsed.error.status || 500;
                            const errType = parsed.error.type || "opencode_error";
                            emitSseError(errMsg, errStatus, errType);
                        }
                    } catch (_) {}
                }
            });

            child.on("close", (code) => {
                if (!emittedAny && !emittedError && (code !== 0 || stderrBuf.trim())) {
                    emitSseError(stderrBuf.trim() || `OpenCode CLI exited with code ${code}`, 502);
                }
                if (res && !res.writableEnded && !res.destroyed) {
                    try {
                        res.write("data: [DONE]\n\n");
                        res.end();
                    } catch (_) {}
                }
                resolve({ ok: true });
            });

            child.on("error", err => {
                if (!res.headersSent) {
                    resolve({ ok: false, error: err.message });
                } else {
                    if (res && !res.writableEnded && !res.destroyed) {
                        try {
                            res.write("data: [DONE]\n\n");
                            res.end();
                        } catch (_) {}
                    }
                    resolve({ ok: true });
                }
            });

            child.stdin.end(promptText, "utf8");
        });
    }

    /**
     * Fallback send() implementation for direct HTTP callers
     */
    async send(args) {
        const { endpoint, headers, payload, timeoutMs = 300000, signal } = args;
        const cleanModel = normalizeOpenCodeModel(payload?.model);

        // If local daemon is alive, fulfill send() via daemon to avoid 429
        const service = getOpenCodeService();
        if (service && (await pingOpenCodeService(service))) {
            const daemonRes = await this.executeViaDaemon({
                service,
                cleanModel,
                messages: payload.messages || [],
                tools: payload.tools || [],
                options: { timeoutMs, signal }
            });
            if (daemonRes.ok) return daemonRes;
        }

        // If CLI is available, fulfill send() via CLI
        const cliPath = getOpenCodeCliPath();
        if (cliPath) {
            const cliRes = await this.executeViaCli({
                cliPath,
                cleanModel,
                messages: payload.messages || [],
                tools: payload.tools || [],
                options: { timeoutMs, signal }
            });
            if (cliRes.ok) return cliRes;
        }

        // Otherwise standard HTTP
        return super.send(args);
    }
}

module.exports = OpenCodeProvider;
