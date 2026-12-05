const http = require("http");
const fs = require("fs");
const path = require("path");
const { sendJSON, postJSON, getChatWorkspace, getChatScratchDir, getChatArtifactsDir } = require("../utils");
const conversationsManager = require("../../core/conversations_manager");
const { getTaskServerTarget } = require("../../core/sandbox_manager");
const { imageGenTasks } = require("./media");

async function handleTaskRoute(req, res) {
    // Intercept image generation background tasks if queried via task APIs
    if (req.url.startsWith("/api/task/stdout/")) {
        const taskId = decodeURIComponent(req.url.replace("/api/task/stdout/", "")).trim();
        if (taskId.startsWith("gen_") && imageGenTasks.has(taskId)) {
            const task = imageGenTasks.get(taskId);
            if (task.status === "completed") {
                return sendJSON(res, 200, {
                    task_id: taskId,
                    status: "completed",
                    done: true,
                    output: task.result?.markdown || `![${task.prompt}](${task.result?.url})`,
                    url: task.result?.url,
                    result: task.result
                });
            } else if (task.status === "failed") {
                return sendJSON(res, 200, {
                    task_id: taskId,
                    status: "failed",
                    done: true,
                    error: task.error,
                    output: `Image generation failed: ${task.error}`
                });
            } else {
                const elapsed = ((Date.now() - task.created_at) / 1000).toFixed(1);
                return sendJSON(res, 200, {
                    task_id: taskId,
                    status: "running",
                    done: false,
                    output: `Image generation in progress in background (${elapsed}s elapsed)...`
                });
            }
        }
    }

    if (req.url.startsWith("/api/task/status/")) {
        const taskId = decodeURIComponent(req.url.replace("/api/task/status/", "")).trim();
        if (taskId.startsWith("gen_") && imageGenTasks.has(taskId)) {
            const task = imageGenTasks.get(taskId);
            return sendJSON(res, 200, {
                task_id: taskId,
                status: task.status,
                running: task.status === "running",
                created_at: task.created_at,
                result: task.result,
                error: task.error
            });
        }
    }

    // Direct Code Execution Engine route: /api/code/run or /api/python/run
    if (req.method === "POST" && (req.url === "/api/code/run" || req.url === "/api/python/run")) {
        try {
            let body = "";
            for await (const chunk of req) body += chunk;
            const args = JSON.parse(body || "{}");
            const result = await postJSON(5000, "/api/code/run", args, 35000);
            return sendJSON(res, 200, result);
        } catch (error) {
            return sendJSON(res, 500, { error: error.message });
        }
    }

    // Proxy terminal tasks to the supervised Node backend with large-output scratch logging
    if (req.url.startsWith("/api/task/")) {
        let reqBody = "";
        try {
            for await (const chunk of req) reqBody += chunk;
        } catch (_) {}

        let parsedBody = {};
        try {
            parsedBody = reqBody ? JSON.parse(reqBody) : {};
        } catch (_) {}

        const chatId = req.headers["x-chat-id"] || parsedBody.chatId || parsedBody.chat_id || "";
        const wsContext = getChatWorkspace(chatId);
        const scratchDir = wsContext?.workspace?.scratchDir || getChatScratchDir(chatId);
        const artifactsDir = wsContext?.workspace?.artifactsDir || getChatArtifactsDir(chatId);

        if (!fs.existsSync(scratchDir)) {
            fs.mkdirSync(scratchDir, { recursive: true });
        }
        if (!fs.existsSync(artifactsDir)) {
            fs.mkdirSync(artifactsDir, { recursive: true });
        }

        if (parsedBody && typeof parsedBody === "object") {
            parsedBody.scratch_dir = scratchDir;
            parsedBody.artifacts_dir = artifactsDir;
            if (!parsedBody.cwd && wsContext?.project?.rootPath) {
                parsedBody.cwd = wsContext.project.rootPath;
            }
            reqBody = JSON.stringify(parsedBody);
        }

        const headers = { ...req.headers };
        if (reqBody) {
            headers["content-length"] = Buffer.byteLength(reqBody);
            delete headers["transfer-encoding"];
        }

        const target = getTaskServerTarget();
        const options = {
            ...target,
            path: req.url,
            method: req.method,
            headers
        };

        // Real-time Event-Stream proxy for streaming command output
        if (req.url.startsWith("/api/task/stream")) {
            const proxyReq = http.request(options, (proxyRes) => {
                res.writeHead(proxyRes.statusCode || 200, {
                    "Content-Type": "text/event-stream",
                    "Cache-Control": "no-cache, no-transform",
                    "Connection": "keep-alive",
                    "Access-Control-Allow-Origin": "*",
                    "X-Accel-Buffering": "no"
                });
                proxyRes.on("data", (chunk) => {
                    res.write(chunk);
                    if (typeof res.flush === "function") res.flush();
                });
                proxyRes.on("end", () => {
                    res.end();
                });
            });
            proxyReq.on("error", (err) => {
                sendJSON(res, 502, { error: `Task daemon unavailable: ${err.message}` });
            });
            if (reqBody) proxyReq.write(reqBody);
            proxyReq.end();
            return;
        }

        const startTime = Date.now();
        const proxyReq = http.request(options, (proxyRes) => {
            let resData = "";
            proxyRes.on("data", (chunk) => { resData += chunk; });
            proxyRes.on("end", () => {
                let json;
                try {
                    json = JSON.parse(resData);
                } catch (_) {}

                if (json && typeof json === "object") {
                    const urlParts = req.url.split("?")[0];
                    if (urlParts === "/api/task/list" || urlParts === "/api/task/clean") {
                        return sendJSON(res, proxyRes.statusCode, json);
                    }

                    const nowMs = Date.now();
                    const elapsed = ((nowMs - startTime) / 1000).toFixed(1);
                    json.ran_for = json.elapsed_seconds ? String(json.elapsed_seconds) : elapsed;
                    const fmtWall = (ms) => new Date(ms).toLocaleString("en-US", {
                        year: "numeric", month: "short", day: "numeric",
                        hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true
                    });
                    const rawStartMs = json.start_time ? (json.start_time > 1e11 ? json.start_time : json.start_time * 1000) : startTime;
                    json.started_at = fmtWall(rawStartMs);
                    if (!json.running) {
                        json.ended_at = fmtWall(nowMs);
                    }

                    let extractedTaskId = "";
                    if (urlParts.startsWith("/api/task/stdout/")) {
                        extractedTaskId = decodeURIComponent(urlParts.replace("/api/task/stdout/", "")).trim();
                    } else if (urlParts.startsWith("/api/task/input/")) {
                        extractedTaskId = decodeURIComponent(urlParts.replace("/api/task/input/", "")).trim();
                    } else if (urlParts.startsWith("/api/task/kill/")) {
                        extractedTaskId = decodeURIComponent(urlParts.replace("/api/task/kill/", "")).trim();
                    } else if (urlParts.startsWith("/api/task/status/")) {
                        extractedTaskId = decodeURIComponent(urlParts.replace("/api/task/status/", "")).trim();
                    }

                    const taskId = json.task_id || extractedTaskId || parsedBody.task_id || parsedBody.id || "";

                    const chatId = req.headers["x-chat-id"] || parsedBody.chatId || "";
                    const wsContext = getChatWorkspace(chatId);
                    const scratchDir = wsContext?.workspace?.scratchDir || getChatScratchDir(chatId);
                    if (!fs.existsSync(scratchDir)) {
                        fs.mkdirSync(scratchDir, { recursive: true });
                    }

                    // Locate or name log file
                    let logFileName = "";
                    if (taskId && fs.existsSync(scratchDir)) {
                        try {
                            const existing = fs.readdirSync(scratchDir).find(f => f.endsWith(`-${taskId}.log`));
                            if (existing) logFileName = existing;
                        } catch (_) {}
                    }
                    if (!logFileName) {
                        const taskName = parsedBody.task_name || parsedBody.name || "";
                        const cleanName = taskName 
                            ? taskName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 30) 
                            : "task";
                        logFileName = `${cleanName}-${taskId || Date.now().toString(36)}.log`;
                    }
                    const logFilePath = path.join(scratchDir, logFileName);
                    const logRelPath = `$SCRATCH/${logFileName}`;

                    // If reading via manage_tasks /api/task/stdout/:taskId and output is empty or daemon returned 404
                    if (urlParts.startsWith("/api/task/stdout/")) {
                        let diskContent = "";
                        if (fs.existsSync(logFilePath)) {
                            try {
                                diskContent = fs.readFileSync(logFilePath, "utf8");
                            } catch (_) {}
                        }
                        if (!diskContent) {
                            const taskRecordPath = path.join(conversationsManager.getStorageRoot(), "tasks", `${taskId}.json`);
                            if (fs.existsSync(taskRecordPath)) {
                                try {
                                    const rec = JSON.parse(fs.readFileSync(taskRecordPath, "utf8"));
                                    diskContent = rec.stdout || rec.output || "";
                                } catch (_) {}
                            }
                        }
                        if (!diskContent && fs.existsSync(scratchDir)) {
                            try {
                                const matched = fs.readdirSync(scratchDir).find(f => f.includes(taskId) && f.endsWith(".log"));
                                if (matched) {
                                    diskContent = fs.readFileSync(path.join(scratchDir, matched), "utf8");
                                }
                            } catch (_) {}
                        }

                        if (diskContent && diskContent.trim()) {
                            json.stdout = diskContent;
                            json.task_id = taskId;
                            json.running = false;
                            json.status = "completed";
                            delete json.error;
                        }
                    }

                    const combinedOutput = (json.stdout || "") + (json.stderr ? "\n" + json.stderr : "");
                    if (combinedOutput && combinedOutput.trim()) {
                        try {
                            if (urlParts.startsWith("/api/task/stdout/") && fs.existsSync(logFilePath)) {
                                // Already in log or read from log
                            } else if (fs.existsSync(logFilePath)) {
                                fs.appendFileSync(logFilePath, combinedOutput, "utf8");
                            } else {
                                fs.writeFileSync(logFilePath, combinedOutput, "utf8");
                            }
                        } catch (err) {
                            console.warn("[TASK LOG SAVE ERROR]", err.message);
                        }
                    }

                    json.scratch_log_path = logRelPath;
                    json.scratch_log_full_path = logFilePath;

                    // Enforce maximum 150 lines per turn on stdout
                    const MAX_LINES = 150;
                    if (json.stdout && typeof json.stdout === "string") {
                        const stdoutLines = json.stdout.split("\n");
                        if (stdoutLines.length > MAX_LINES) {
                            const kept = stdoutLines.slice(-MAX_LINES).join("\n");
                            json.stdout = `[Output truncated ... showing last ${MAX_LINES} lines]\n${kept}`;
                            json.is_large_output = true;
                            json.truncated_lines = kept;
                        }
                    }

                    // Enforce maximum 150 lines per turn on stderr
                    if (json.stderr && typeof json.stderr === "string") {
                        const stderrLines = json.stderr.split("\n");
                        if (stderrLines.length > MAX_LINES) {
                            const kept = stderrLines.slice(-MAX_LINES).join("\n");
                            json.stderr = `[Output truncated ... showing last ${MAX_LINES} lines]\n${kept}`;
                            json.is_large_output = true;
                        }
                    }

                    const finalStatus = (urlParts.startsWith("/api/task/stdout/") && json.stdout && !json.error) ? 200 : proxyRes.statusCode;
                    return sendJSON(res, finalStatus, json);
                }

                res.writeHead(proxyRes.statusCode, proxyRes.headers);
                res.end(resData);
            });
        });

        proxyReq.on("error", (e) => {
            console.error(`[PROXY ERROR] Task daemon unreachable: ${e.message}`);
            sendJSON(res, 500, { error: "Task daemon is not responding." });
        });

        if (reqBody) {
            proxyReq.write(reqBody);
        }
        proxyReq.end();
    }
}

module.exports = {
    handleTaskRoute
};
