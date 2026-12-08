/* =========================================================
   CHAT TOOL BADGES, COMPACTION BADGES & CHECKPOINT MODAL
   ========================================================= */
import { escapeHTML, wrapTablesForScroll } from "../utils/dom.js";
import { renderIcons } from "../utils/icons.js";
import { state } from "../state.js";
import { parseMarkdown, extractThoughtAndContent, bindInteractiveCodeBlocks, renderMermaidInElement, renderMath } from "./renderer.js";
import { saveCurrentChatState } from "../services/storage.js";
import { requestScrollToBottom } from "./chat-ui.js";
import { getTool, normalizeToolName } from "../tools/registry.js";
import { openTerminal } from "./terminal-drawer.js";
import { setBadgeDiffStats } from "../tools/badge-sync.js";
import { renderCodeViewerCardHtml, renderCodeViewerRowsHtml, bindDiffViewerCards } from "./diff-viewer.js";


/**
 * Extracts a concise command name tag from a raw shell command line
 * when the model did not supply an explicit task_name.
 *
 * @param {string} rawCmd
 * @returns {string}
 */
const CHEVRON_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`;

export function deriveCommandTag(rawCmd) {
    if (!rawCmd || typeof rawCmd !== "string") return "command";
    let cmd = rawCmd.trim();
    if (!cmd) return "command";

    // Single simple short commands stay as-is (e.g. "ls -la", "pwd")
    if (cmd.length <= 40 && !cmd.includes("&&") && !cmd.includes(";") && !cmd.includes("\n")) {
        return cmd;
    }

    // 1. Remove leading directory navigation: cd <path> && or cd <path>;
    cmd = cmd.replace(/^cd\s+[^&;\n]+\s*(?:&&|;)\s*/i, "");

    // 2. Remove leading environment assignments: FOO=bar BAZ=1
    cmd = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=[^&;\s]+\s+)+/, "");

    // 3. Remove leading echo markers: echo "..." && or echo "...";
    cmd = cmd.replace(/^echo\s+["'][^"']*["']\s*(?:&&|;)\s*/i, "");

    // 4. If command has a loop or runner, extract the primary executable + arg
    const loopMatch = cmd.match(/\b(?:timeout\s+\d+\s+)?(node|python3?|pytest|jest|vitest|cargo\s+test|npm\s+test)\s+([^\s;&>]+)/i);
    if (loopMatch) {
        const bin = loopMatch[1];
        let target = loopMatch[2].replace(/["']/g, "").split("/").pop();
        if (target.startsWith("$")) {
            const listMatch = cmd.match(/\bfor\s+\w+\s+in\s+([^\s;&]+)/i);
            if (listMatch) {
                target = listMatch[1].replace(/["']/g, "").split("/").pop();
            }
        }
        return `${bin} ${target}`;
    }

    // 5. Inspect substantive segments separated by && or ;
    const segments = cmd.split(/\s*(?:&&|;|\n)\s*/).map(s => s.trim()).filter(Boolean);
    const substantive = segments.find(s => !/^echo\b/i.test(s)) || segments[0] || cmd;

    // 6. Inspect the first pipe command
    const pipeCmd = substantive.split(/\s*\|\s*/)[0].trim();
    const tokens = pipeCmd.split(/\s+/).filter(Boolean);

    // 7. Standard CLI tooling (git, npm, npx, cargo, docker, pnpm, yarn, etc.)
    if (tokens.length >= 2 && ["git", "npm", "npx", "pnpm", "yarn", "docker", "cargo", "go", "kubectl"].includes(tokens[0])) {
        if (tokens[1] === "run" && tokens[2]) {
            return `${tokens[0]} run ${tokens[2]}`;
        }
        const sub = tokens[1].replace(/^-+/, "");
        return `${tokens[0]} ${sub}`;
    }

    // 8. Script runners (node, python, bash, sh)
    if (tokens.length >= 2 && ["node", "python", "python3", "bash", "sh"].includes(tokens[0])) {
        const file = tokens[1].split("/").pop();
        return `${tokens[0]} ${file}`;
    }

    // 9. If clean enough, return
    if (pipeCmd.length <= 40) {
        return pipeCmd;
    }

    // 10. Truncate long commands cleanly
    return pipeCmd.slice(0, 38) + "…";
}

/**
 * Resolves tool configuration, icon, label, and detail strings for a given tool execution.
 * Pure function to enable characterization testing and decoupled UI rendering.
 */
export function getToolBadgeConfig(rawToolName, args = {}) {
    const toolName = normalizeToolName ? normalizeToolName(rawToolName) : rawToolName;
    let icon = "terminal";
    let label = "Executed";
    let runningLabel = "Executing";
    let detail = "";
    let detailHtml = null;
    let diffStatsHtml = "";
    let isCommandTask = false;

    if (toolName === "web_search") {
        const isFetch = String(args.type || "").toLowerCase() === "fetch" || /^https?:\/\//i.test(args.query || "");
        icon = isFetch ? "globe" : "search";
        label = isFetch ? "Fetched" : "Searched for";
        runningLabel = isFetch ? "Fetching" : "Searching";
        detail = args.query || args.url || args.search || "web query";
        isCommandTask = true;
    } else if (toolName === "fetch_web_content" || toolName === "web_fetch") {
        icon = "globe";
        label = "Fetched";
        runningLabel = "Fetching";
        const urlList = Array.isArray(args.urls) ? args.urls : (args.url ? [args.url] : (args.query ? [args.query] : []));
        detail = urlList.length === 1 ? urlList[0] : (urlList.length > 1 ? `${urlList.length} pages (${urlList[0]}...)` : "web content");
        isCommandTask = true;
    } else if (toolName === "run_task" || toolName === "run_command") {
        icon = "play";
        label = "Ran command";
        runningLabel = "Running command";
        const taskName = args.task_name || args.name;
        const cmdStr = args.command || args.CommandLine || args.cmd;
        const derivedTag = (!taskName && cmdStr) ? deriveCommandTag(cmdStr) : "";
        detail = taskName || derivedTag || cmdStr || "task command";
        isCommandTask = true;
    } else if (toolName === "manage_tasks" || toolName === "manage_task") {
        const action = (args.action || args.subcommand || "").toLowerCase();
        const taskId = args.task_id || args.id || "task";
        if (action === "kill_task" || action === "kill") {
            icon = "octagon";
            label = "Killed task";
            runningLabel = "Killing task";
            detail = taskId;
        } else if (action === "status" || action === "stdout" || action === "get_output") {
            icon = "file-text";
            label = "Checked task";
            runningLabel = "Checking task";
            detail = taskId;
        } else {
            icon = "keyboard";
            const val = args.input !== undefined ? args.input : (args.text !== undefined ? args.text : (args.key || ""));
            const isKey = typeof val === "string" && (/^(ctrl|alt|control|shift)[\+\-\s]/i.test(val.trim()) || ["enter", "esc", "escape", "tab"].includes(val.trim().toLowerCase()));
            label = isKey ? "Sent key" : "Sent input";
            runningLabel = isKey ? "Sending key" : "Sending input";
            detail = `${taskId}: ${val}`;
        }
        isCommandTask = true;
    } else if (toolName === "task_stdout") {
        icon = "file-text";
        label = "Checked task";
        detail = args.task_id || "task output";
        isCommandTask = true;
    } else if (toolName === "task_send_input") {
        icon = "keyboard";
        const isKeycode = args.type === "keycode" || !!args.combination;
        label = isKeycode ? "Sent key" : "Sent input";
        const val = isKeycode ? (args.combination || "key") : (args.field !== undefined ? args.field : (args.input_string || ""));
        detail = `${args.task_id}: ${val}`;
        isCommandTask = true;
    } else if (toolName === "task_kill") {
        icon = "octagon";
        label = "Killed task";
        detail = args.task_id || "process";
    } else if (toolName === "sleep") {
        icon = "clock";
        label = "Sleeping…";
        detail = `${args.seconds || 1}s timer`;
    } else if (toolName === "schedule") {
        icon = "clock";
        const hasTask = Boolean(args.task || args.task_id);
        label = hasTask ? "Scheduled task…" : "Scheduled timer…";
        const targetTask = hasTask ? ` (${args.task || args.task_id})` : "";
        const duration = args.time ?? args.sleep_time ?? args.seconds ?? 5;
        detail = args.reason ? `${args.reason}${targetTask}` : `${duration}s timer${targetTask}`;
        isCommandTask = true;
    } else if (toolName === "idle") {
        icon = "hourglass";
        label = args.task_id ? "Waiting for task…" : "Idling…";
        const targetTask = args.task_id ? ` (${args.task_id})` : "";
        detail = args.reason ? `${args.reason}${targetTask}` : `${args.seconds || 5}s timer${targetTask}`;
        isCommandTask = true;
    } else if (toolName === "read_file") {
        const filePath = args.path || args.AbsolutePath || args.file_path || args.target_file || "";
        const isImg = /\.(png|jpe?g|webp|gif|svg|bmp|ico|tiff?)$/i.test(filePath) 
            || args.type === "image" 
            || (typeof args.mime === "string" && args.mime.startsWith("image/"));
        if (isImg) {
            icon = "image";
            label = "Viewed Image";
            runningLabel = "Viewing Image";
            detail = filePath || "image";
        } else {
            icon = "file-text";
            label = "Read file";
            runningLabel = "Reading file";
            const start = args.start_line !== undefined ? args.start_line : args.StartLine;
            const end = args.end_line !== undefined ? args.end_line : args.EndLine;
            const offset = args.content_offset !== undefined ? args.content_offset : (args.ContentOffset !== undefined ? args.ContentOffset : args.offset);
            const lineSpan = (start || end) ? ` (lines ${start || 1}-${end || "end"})` : "";
            const offsetSpan = offset ? ` [offset: ${offset}]` : "";
            detail = `${filePath || "file"}${lineSpan}${offsetSpan}`;
        }
        isCommandTask = true;
    } else if (toolName === "list_dir") {
        icon = "folder";
        label = "Listed directory";
        runningLabel = "Listing directory";
        detail = args.DirectoryPath || args.path || args.dir_path || args.dirPath || ".";
        isCommandTask = true;
    } else if (toolName === "write_file") {
        const isArtifact = (args.path || "").startsWith("$ARTIFACTS/") || (args.path || "").startsWith("${ARTIFACTS}/");
        icon = isArtifact ? "file-code" : "file-edit";
        label = isArtifact ? "Wrote artifact" : "Wrote file";
        runningLabel = isArtifact ? "Writing artifact" : "Writing file";
        const filePath = args.path || args.TargetFile || "file";
        detail = filePath;
        const contentStr = args.content || args.CodeContent || "";
        if (contentStr) {
            const lineCount = contentStr.split("\n").length;
            diffStatsHtml = `<span class="badge-diff-stat add">+${lineCount}</span>`;
        }
        isCommandTask = true;
    } else if (toolName === "grep_search") {
        icon = "search";
        label = "Searched code";
        runningLabel = "Searching code";
        const targetPath = args.SearchPath || args.path || args.search_path || "";
        const scope = targetPath && targetPath !== "." ? ` in ${targetPath}` : "";
        const queryTerm = args.Query !== undefined ? args.Query : (args.query || args.pattern || "");
        detail = `"${queryTerm}"${scope}`;
        isCommandTask = true;
    } else if (toolName === "replace_file_content" || toolName === "search_and_replace" || toolName === "edit_file" || toolName === "replace_in_file" || toolName === "str_replace") {
        icon = "edit-3";
        label = "Edited file";
        runningLabel = "Editing file";
        const filePath = args.path || args.Path || args.TargetFile || args.file_path || args.file || "file";
        const targetStr = args.target_content || args.TargetContent || args.target || args.Target || args.old_str || "";
        const replStr = args.replacement_content || args.ReplacementContent || args.replacement || args.Replacement || args.new_str || "";
        detail = filePath;
        if (targetStr || replStr) {
            const dels = targetStr ? targetStr.split("\n").length : 0;
            const adds = replStr ? replStr.split("\n").length : 0;
            let statHtml = "";
            if (adds > 0) statHtml += `<span class="badge-diff-stat add">+${adds}</span>`;
            if (dels > 0) statHtml += `<span class="badge-diff-stat del">-${dels}</span>`;
            diffStatsHtml = statHtml;
        }
        isCommandTask = true;
    } else if (toolName === "multi_replace_file_content") {
        icon = "edit-3";
        label = "Multi-edited file";
        runningLabel = "Editing file";
        label = "Multi-edited file";
        const filePath = args.path || args.TargetFile || "file";
        const chunks = Array.isArray(args.replacement_chunks) ? args.replacement_chunks : [];
        detail = filePath;
        let totalAdds = 0;
        let totalDels = 0;
        for (const c of chunks) {
            const t = c.target_content || c.TargetContent || "";
            const r = c.replacement_content || c.ReplacementContent || "";
            if (t) totalDels += t.split("\n").length;
            if (r) totalAdds += r.split("\n").length;
        }
        if (totalAdds > 0 || totalDels > 0) {
            let statHtml = "";
            if (totalAdds > 0) statHtml += `<span class="badge-diff-stat add">+${totalAdds}</span>`;
            if (totalDels > 0) statHtml += `<span class="badge-diff-stat del">-${totalDels}</span>`;
            diffStatsHtml = statHtml;
        }
        isCommandTask = true;
    } else if (toolName === "run_python") {
        icon = "terminal";
        label = "Ran Python";
        const snippet = (args.code || "").trim().split("\n")[0].slice(0, 45);
        detail = snippet ? `\`${snippet}\`` : "Python snippet";
        isCommandTask = true;
    } else if (toolName === "generate_image") {
        icon = "image";
        label = "Generated image";
        detail = args.prompt || "image generation";
        isCommandTask = true;
    } else if (toolName === "get_image_status") {
        icon = "image";
        label = "Checked image";
        detail = args.task_id || "image status";
        isCommandTask = false;
    } else if (toolName === "write_todos") {
        icon = "list-todo";
        label = "Task plan";
        const todos = Array.isArray(args.todos) ? args.todos : [];
        const completed = todos.filter(t => t.status === "completed").length;
        const inProg = todos.find(t => t.status === "in_progress");
        const inProgText = inProg ? ` • In progress: ${inProg.content}` : (todos.length > 0 && completed === todos.length ? " • All completed" : "");
        detail = `${completed}/${todos.length} completed${inProgText}`;
        isCommandTask = true;
    } else if (toolName === "ask_question" || toolName === "ask_questions") {
        icon = "help-circle";
        label = "Asked question";
        const qList = Array.isArray(args.questions) ? args.questions : (args.question ? [args] : []);
        const firstQ = qList[0]?.question || args.question || "clarifying question";
        detail = qList.length > 1 ? `${firstQ} (+${qList.length - 1} more)` : firstQ;
        isCommandTask = true;
    } else if (toolName === "list_mcp" || toolName === "list_mcp_tools" || toolName === "mcp_list") {
        icon = "plug";
        label = "Listed MCP";
        runningLabel = "Listing MCP";
        const serverTarget = args.server || args.serverId || "";
        detail = serverTarget ? `server: ${serverTarget}` : "all servers";
        isCommandTask = true;
    } else if (toolName === "call_mcp" || toolName === "call_mcp_tool" || toolName === "mcp_call") {
        icon = "plug";
        const sId = args.server || "";
        label = sId ? `MCP [${sId}]` : "MCP";
        runningLabel = sId ? `Calling [${sId}]` : "Calling MCP";
        const targetTool = args.tool || args.name || "tool";
        const argKeys = Object.keys(args.args || {});
        const argSummary = argKeys.length > 0 ? ` (${argKeys.slice(0, 3).join(", ")})` : "";
        detail = `${targetTool}${argSummary}`;
        isCommandTask = true;
    } else if (toolName.startsWith("mcp_")) {
        icon = "plug";
        const registered = getTool ? getTool(toolName) : null;
        const serverName = registered?.serverId || toolName.slice(4).split("_")[0] || "tool";
        const mcpToolName = registered?.originalName || (toolName.slice(4).split("_").slice(1).join("_") || toolName);
        label = `MCP [${serverName}]`;
        const argKeys = Object.keys(args || {});
        const argSummary = argKeys.length > 0 ? ` (${argKeys.slice(0, 3).join(", ")})` : "";
        detail = `${mcpToolName}${argSummary}`;
        isCommandTask = true;
    }

    const isTimer = toolName === "sleep" || toolName === "idle" || toolName === "schedule";
    const isCommandToolType = (toolName === "run_task" || toolName === "run_command" || toolName === "terminal" || toolName === "bash" || toolName === "shell");
    const isCommand = isCommandToolType || Boolean(args && (args.command || args.CommandLine || args.cmd || args.script || args.code));
    const hasRing = isTimer || isCommand;

    const detailLines = String(detail || "").split("\n");
    const isDetailMulti = detailLines.length > 3;
    const compactDetail = isDetailMulti
        ? detailLines.slice(0, 3).join("\n") + "\n…"
        : detail;

    let displayCmd = "";
    if (toolName === "write_todos") {
        const todos = Array.isArray(args.todos) ? args.todos : [];
        const completed = todos.filter(t => t.status === "completed").length;
        const items = todos.map(t => {
            const sym = t.status === "completed" ? "[✓]" : (t.status === "in_progress" ? "[▶]" : "[ ]");
            return `${sym} ${t.content}`;
        }).join("\n");
        displayCmd = `PLAN (${completed}/${todos.length} completed):\n${items}`;
    } else if (toolName === "ask_question" || toolName === "ask_questions") {
        const qList = Array.isArray(args.questions) ? args.questions : (args.question ? [args] : []);
        displayCmd = qList.map((q, idx) => {
            const opts = (Array.isArray(q.options) ? q.options : []).map((o, oi) => `  ${oi + 1}. ${o}`).join("\n");
            return `QUESTION ${idx + 1}: ${q.question || ""}\n${opts}`;
        }).join("\n\n") || "Questionnaire";
    } else if (toolName === "write_file") {
        displayCmd = `Write to ${args.path || "file"}`;
    } else if (toolName === "replace_file_content" || toolName === "search_and_replace") {
        displayCmd = `EDIT: ${args.path || "file"}${args.description ? ` (${args.description})` : ""}`;
    } else if (toolName === "multi_replace_file_content") {
        displayCmd = `MULTI-EDIT: ${args.path || "file"}${args.description ? ` (${args.description})` : ""}`;
    } else if (toolName === "list_dir") {
        displayCmd = `LIST DIR: ${args.DirectoryPath || args.path || args.dir_path || "."}`;
    } else if (toolName === "read_file") {
        const filePath = args.path || args.AbsolutePath || args.file_path || args.target_file || "";
        const isImg = /\.(png|jpe?g|webp|gif|svg|bmp|ico|tiff?)$/i.test(filePath) 
            || args.type === "image" 
            || (typeof args.mime === "string" && args.mime.startsWith("image/"));
        if (isImg) {
            displayCmd = `VIEW IMAGE: ${filePath || "image"}`;
        } else {
            const span = (args.start_line || args.end_line) ? ` (lines ${args.start_line || 1}-${args.end_line || "end"})` : "";
            displayCmd = `READ: ${filePath || "file"}${span}`;
        }
    } else if (toolName === "schedule" || toolName === "idle") {
        const duration = args.time ?? args.sleep_time ?? args.seconds ?? 5;
        const taskInfo = (args.task || args.task_id) ? ` (hooked on ${args.task || args.task_id}, wake: ${args.wake_on || "exit"})` : "";
        displayCmd = `Schedule timer: ${duration}s${taskInfo}${args.reason ? ` - ${args.reason}` : ""}${args.end_response ? `\nEnd response: ${args.end_response}` : ""}`;
    } else {
        displayCmd = args.command || args.CommandLine || args.cmd || args.script || args.code || args.input_string || (Array.isArray(args.urls) ? args.urls.join("\n") : args.url) || (args.task_id ? `Task: ${args.task_id}` : "");
        if (!displayCmd) {
            displayCmd = args.task_name || args.name || "Task execution";
        }
    }

    const isRunTaskWithTitle = (toolName === "run_task" || toolName === "run_command") && (args.task_name || args.name || (displayCmd && detail && displayCmd !== detail && detail !== "task command" && displayCmd !== "Task execution" ? detail : false));
    const isArtifact = toolName === "write_file" && ((args.path || "").startsWith("$ARTIFACTS/") || (args.path || "").startsWith("${ARTIFACTS}/"));

    const cmdLines = String(displayCmd || "").split("\n");
    const isCmdMulti = cmdLines.length > 3;
    const compactCmd = isCmdMulti
        ? cmdLines.slice(0, 3).join("\n") + "\n…"
        : displayCmd;

    return {
        icon,
        label,
        runningLabel,
        detail,
        detailHtml,
        diffStatsHtml,
        compactDetail,
        isDetailMulti,
        detailLines,
        isCommandTask,
        isTimer,
        isCommand,
        hasRing,
        isArtifact,
        isRunTaskWithTitle,
        displayCmd,
        compactCmd,
        isCmdMulti,
        cmdLines
    };
}

/**
 * Creates and appends a tool execution badge into the message container.
 */
export function addToolBadge(element, toolName, args) {
    const chat = document.getElementById("chat");
    const wrapper = element.querySelector(".activity-wrapper");
    const searchContainer = element.querySelector(".search-items-container");
    
    if (wrapper) {
        wrapper.style.display = "block";
        if (!element.dataset.manuallyToggled) {
            wrapper.classList.add("open");
        }
    }

    const config = getToolBadgeConfig(toolName, args);
    const {
        icon,
        label,
        runningLabel,
        detail,
        detailHtml,
        diffStatsHtml,
        compactDetail,
        isDetailMulti,
        detailLines,
        isCommandTask,
        isCommand,
        hasRing,
        isArtifact,
        isRunTaskWithTitle,
        displayCmd,
        compactCmd,
        isCmdMulti,
        cmdLines
    } = config;

    const isClassics = (typeof document !== "undefined") && (
        (typeof document.documentElement?.getAttribute === "function" && ["classics", "silica"].includes(document.documentElement.getAttribute("data-ui-style"))) ||
        (document.body?.classList?.contains && (document.body.classList.contains("ui-style-classics") || document.body.classList.contains("ui-style-silica")))
    );
    const codeIconHtml = (isRunTaskWithTitle && !isClassics)
        ? `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-code preview-icon" aria-hidden="true" style="display:inline-block; vertical-align:-2px; margin: 0 4px; opacity:0.8;"><path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/></svg>` 
        : ``;

    const isFileEditTool = ["replace_file_content", "multi_replace_file_content", "search_and_replace", "edit_file", "replace_in_file", "str_replace"].includes(toolName);
    const editFilePath = isFileEditTool ? (args.path || args.Path || args.TargetFile || args.target_file || args.file_path || args.file || "") : "";

    if (isFileEditTool && editFilePath && searchContainer) {
        let existingEditBadge = null;
        const editBadges = searchContainer.querySelectorAll(".search-badge-item.file-edit-badge");
        for (const b of editBadges) {
            if (b.dataset.editFile === editFilePath) {
                existingEditBadge = b;
                break;
            }
        }
        if (existingEditBadge) {
            existingEditBadge._editCount = (existingEditBadge._editCount || 1) + 1;
            existingEditBadge.classList.add("is-editing");
            const labelEl = existingEditBadge.querySelector(".search-label");
            if (labelEl) labelEl.textContent = "Editing";

            let countEl = existingEditBadge.querySelector(".badge-edit-count");
            if (!countEl) {
                countEl = document.createElement("span");
                countEl.className = "badge-edit-count";
                const queryEl = existingEditBadge.querySelector(".search-query");
                if (queryEl) queryEl.insertAdjacentElement("afterend", countEl);
            }
            countEl.textContent = `(${existingEditBadge._editCount} edits)`;
            countEl.classList.remove("count-updated");
            void countEl.offsetWidth;
            countEl.classList.add("count-updated");

            if (chat) requestScrollToBottom(chat);
            return existingEditBadge;
        }
    }

    const item = document.createElement("div");
    item.className = "search-badge-item is-running" + (hasRing ? " timer-badge" : "") + (isCommandTask ? " clickable-badge" : "") + (isDetailMulti ? " has-multiline" : "");
    if (isFileEditTool && editFilePath) {
        item.classList.add("file-edit-badge", "is-editing");
        item.dataset.editFile = editFilePath;
        item._editCount = 1;
        item._totalAdded = 0;
        item._totalRemoved = 0;
        item._editSteps = [];
    }
    if (isCommandTask) {
        item.setAttribute("role", "button");
        item.setAttribute("tabindex", "0");
        item.setAttribute("aria-expanded", "false");
        item.setAttribute("aria-label", `Toggle ${label.toLowerCase()} output`);
    }

    if (isArtifact) {
        item.dataset.artifactPath = args.path;
        item.classList.add("artifact-badge-item");
    }

    item.innerHTML = `
        <div class="search-icon-circle ${hasRing ? 'has-timer-ring' : ''}">
            ${hasRing ? `
            <svg class="timer-ring-svg" viewBox="0 0 36 36" aria-hidden="true">
                <circle class="timer-ring-bg" cx="18" cy="18" r="17.25" />
                <circle class="timer-ring-bar" cx="18" cy="18" r="17.25" transform="rotate(-90 18 18)" />
            </svg>
            ` : ''}
            <i data-lucide="${icon}" aria-hidden="true"></i>
        </div>
        <div>
            <span class="search-label">${runningLabel || label}</span>
            ${codeIconHtml}
            <span class="search-query ${detailLines.length > 1 ? 'is-multiline' : ''}" data-full="${escapeHTML(detail)}" data-compact="${escapeHTML(compactDetail)}">${detailHtml || escapeHTML(compactDetail)}</span>
            ${isFileEditTool ? `<span class="badge-edit-count">(1 edit)</span>` : ''}
            ${diffStatsHtml ? `<span class="badge-diff-stats">${diffStatsHtml}</span>` : ""}
            ${isArtifact ? `
            <span class="checkpoint-badge-actions">
                <button type="button" class="checkpoint-view-btn artifact-open-btn" data-path="${escapeHTML(args.path)}" title="View artifact modal" aria-label="View artifact">
                    <i data-lucide="eye"></i>
                    <span>View</span>
                </button>
            </span>
            ` : ''}
            ${isCommandTask ? `<span class="badge-expand-chevron" aria-hidden="true">${CHEVRON_SVG}</span>` : ''}
        </div>
    `;

    searchContainer.appendChild(item);

    if (toolName === "write_file") {
        const collapseDiv = document.createElement("div");
        collapseDiv.className = "badge-collapse";
        const filePath = args.path || args.TargetFile || args.file_path || "";
        const initialContent = args.content || args.CodeContent || "";
        collapseDiv.innerHTML = `
            <div class="badge-collapse-inner">
                ${renderCodeViewerCardHtml({
                    code: initialContent || (filePath ? `// Writing ${filePath}...` : "// Writing content..."),
                    filePath,
                    startLine: 1
                })}
            </div>
        `;
        searchContainer.appendChild(collapseDiv);
        item._collapseDiv = collapseDiv;
        bindDiffViewerCards(collapseDiv);
    } else if (isCommandTask) {
        const collapseDiv = document.createElement("div");
        collapseDiv.className = "badge-collapse";
        collapseDiv.innerHTML = `
            <div class="badge-collapse-inner">
                <div class="command-output-box">
                    <pre>${isCommand ? `<div class="command-output-cmd ${isCmdMulti ? 'is-compact' : ''}" data-full="${escapeHTML(displayCmd)}" data-compact="${escapeHTML(compactCmd)}"><div class="command-cmd-text">${escapeHTML(compactCmd)}</div><button type="button" class="badge-open-pty-btn" title="Open Interactive Terminal (Ctrl+\`)"><i data-lucide="terminal"></i><span>Terminal</span></button>${isCmdMulti ? `<div class="cmd-toggle-row"><button type="button" class="cmd-compact-toggle" aria-expanded="false"><span class="cmd-toggle-label">Expand</span> <span class="cmd-toggle-lines">(${cmdLines.length} lines)</span></button></div>` : ''}</div><hr class="command-output-sep">` : ''}<div class="command-output-res"></div></pre>
                </div>
            </div>
        `;

        if (isArtifact) {
            const noteEl = document.createElement("div");
            noteEl.className = "command-output-artifact-note";
            noteEl.innerHTML = `
                <span><i data-lucide="file-code" style="vertical-align:-2px; margin-right:4px;"></i> Persistent Project Artifact: <code>${escapeHTML(args.path)}</code></span>
                <button type="button" class="checkpoint-view-btn artifact-open-btn" data-path="${escapeHTML(args.path)}" title="Open Artifact in Modal">
                    <i data-lucide="eye"></i>
                    <span>Open Full Document</span>
                </button>
            `;
            collapseDiv.querySelector(".badge-collapse-inner pre")?.appendChild(noteEl);
        }

        item._displayCmd = displayCmd;
        collapseDiv.querySelector(".badge-open-pty-btn")?.addEventListener("click", (e) => {
            e.stopPropagation();
            openTerminal({ command: item._displayCmd || displayCmd });
        });

        searchContainer.appendChild(collapseDiv);
        item._collapseDiv = collapseDiv;
    }

    renderIcons(item);
    if (chat) requestScrollToBottom(chat);
    return item;
}

/**
 * Extracts a partial or complete file path from in-flight streaming JSON arguments.
 *
 * @param {string} rawJson
 * @returns {string}
 */
export function extractStreamingPath(rawJson) {
    if (!rawJson || typeof rawJson !== "string") return "";
    const m = rawJson.match(/"(?:path|Path|TargetFile|target_file|file_path|FilePath|file|File|filename|fileName)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"?/i);
    if (m && m[1]) {
        try {
            return JSON.parse(`"${m[1]}"`);
        } catch (_) {
            return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        }
    }
    return "";
}

/**
 * Extracts a partial or complete command string from in-flight streaming JSON arguments.
 *
 * @param {string} rawJson
 * @returns {string}
 */
export function extractStreamingCommand(rawJson) {
    if (!rawJson || typeof rawJson !== "string") return "";
    const m = rawJson.match(/"(?:command|CommandLine|cmd|script|code|input_string)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"?/i);
    if (m && m[1]) {
        try {
            return JSON.parse(`"${m[1]}"`);
        } catch (_) {
            return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        }
    }
    return "";
}

/**
 * Extracts a partial or complete task name/title from in-flight streaming JSON arguments.
 *
 * @param {string} rawJson
 * @returns {string}
 */
export function extractStreamingTaskName(rawJson) {
    if (!rawJson || typeof rawJson !== "string") return "";
    const m = rawJson.match(/"(?:task_name|taskName|title|name)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"?/i);
    if (m && m[1]) {
        try {
            return JSON.parse(`"${m[1]}"`);
        } catch (_) {
            return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        }
    }
    return "";
}

/**
 * Computes live diff stats (+lines, -lines) from in-flight streaming JSON arguments.
 *
 * @param {string} toolName
 * @param {string} rawJson
 * @returns {{adds: number, dels: number}|null}
 */
export function extractStreamingDiffCounts(toolName, rawJson) {
    if (!rawJson || typeof rawJson !== "string") return null;

    const isWriteTool = ["write_file", "create_file", "write_to_file", "save_file"].includes(toolName);
    const isEditTool = ["replace_file_content", "search_and_replace", "edit_file", "replace_in_file", "str_replace"].includes(toolName);

    if (isWriteTool) {
        const contentMatch = rawJson.match(/"(?:content|Content|CodeContent|code|text)"\s*:\s*"/i);
        if (!contentMatch) return null;

        const valueStart = contentMatch.index + contentMatch[0].length;
        const valuePortion = rawJson.slice(valueStart);

        let lineCount = 1;
        for (let i = 0; i < valuePortion.length; i++) {
            if (valuePortion[i] === '"') {
                break;
            }
            if (valuePortion[i] === "\n") {
                lineCount++;
            } else if (valuePortion[i] === "\\" && valuePortion[i + 1] === "n") {
                lineCount++;
                i++;
            } else if (valuePortion[i] === "\\") {
                i++;
            }
        }
        return { adds: lineCount, dels: 0 };
    }

    if (isEditTool) {
        let dels = 0;
        let adds = 0;

        const targetMatch = rawJson.match(/"(?:target_content|TargetContent|target|Target|old_str|oldStr)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"?/i);
        if (targetMatch && targetMatch[1]) {
            const rawTarget = targetMatch[1];
            let targetLines = 1;
            for (let i = 0; i < rawTarget.length; i++) {
                if (rawTarget[i] === "\n" || (rawTarget[i] === "\\" && rawTarget[i + 1] === "n")) {
                    targetLines++;
                    if (rawTarget[i] === "\\") i++;
                }
            }
            dels = targetLines;
        }

        const replKeyMatch = rawJson.match(/"(?:replacement_content|ReplacementContent|replacement|Replacement|new_str|newStr)"\s*:\s*"/i);
        if (replKeyMatch) {
            const replStart = replKeyMatch.index + replKeyMatch[0].length;
            const replPortion = rawJson.slice(replStart);
            let replLines = 1;
            for (let i = 0; i < replPortion.length; i++) {
                if (replPortion[i] === '"') {
                    break;
                }
                if (replPortion[i] === "\n" || (replPortion[i] === "\\" && replPortion[i + 1] === "n")) {
                    replLines++;
                    if (replPortion[i] === "\\") i++;
                } else if (replPortion[i] === "\\") {
                    i++;
                }
            }
            adds = replLines;
        }

        if (dels > 0 || adds > 0) {
            return { adds, dels };
        }
    }

    if (toolName === "multi_replace_file_content") {
        const countRawLines = (str) => {
            if (!str) return 0;
            let lines = 1;
            for (let i = 0; i < str.length; i++) {
                if (str[i] === "\n" || (str[i] === "\\" && str[i + 1] === "n")) {
                    lines++;
                    if (str[i] === "\\") i++;
                }
            }
            return lines;
        };
        const replMatches = rawJson.match(/"(?:replacement_content|ReplacementContent|replacement|Replacement|new_str|newStr)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"?/gi);
        const targetMatches = rawJson.match(/"(?:target_content|TargetContent|target|Target|old_str|oldStr)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"?/gi);
        let totalAdds = 0;
        let totalDels = 0;
        if (Array.isArray(targetMatches)) {
            for (const tm of targetMatches) {
                const m = tm.match(/"(?:target_content|TargetContent|target|Target|old_str|oldStr)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"?/i);
                if (m && m[1]) {
                    totalDels += countRawLines(m[1]);
                }
            }
        }
        if (Array.isArray(replMatches)) {
            for (const rm of replMatches) {
                const m = rm.match(/"(?:replacement_content|ReplacementContent|replacement|Replacement|new_str|newStr)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"?/i);
                if (m && m[1]) {
                    totalAdds += countRawLines(m[1]);
                }
            }
        }
        if (totalAdds > 0 || totalDels > 0) {
            return { adds: totalAdds, dels: totalDels };
        }
    }

    return null;
}

/**
 * Extracts partial or complete file text from in-flight streaming JSON arguments
 * (e.g. "content" or "CodeContent" field).
 *
 * @param {string} rawJson
 * @returns {string}
 */
export function extractStreamingContent(rawJson) {
    if (!rawJson || typeof rawJson !== "string") return "";
    const keyMatch = rawJson.match(/"(?:content|Content|CodeContent|code|text|replacement_content|ReplacementContent|replacement|Replacement)"\s*:\s*"/i);
    if (!keyMatch) return "";
    const startIdx = keyMatch.index + keyMatch[0].length;
    let unescaped = "";
    for (let i = startIdx; i < rawJson.length; i++) {
        const ch = rawJson[i];
        if (ch === '\\' && i + 1 < rawJson.length) {
            const next = rawJson[i + 1];
            if (next === '"') { unescaped += '"'; i++; }
            else if (next === '\\') { unescaped += '\\'; i++; }
            else if (next === 'n') { unescaped += '\n'; i++; }
            else if (next === 'r') { unescaped += '\r'; i++; }
            else if (next === 't') { unescaped += '\t'; i++; }
            else if (next === 'u' && i + 5 < rawJson.length) {
                const hex = rawJson.slice(i + 2, i + 6);
                if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                    unescaped += String.fromCharCode(parseInt(hex, 16));
                    i += 5;
                } else {
                    unescaped += ch;
                }
            } else {
                unescaped += ch;
            }
        } else if (ch === '"') {
            break;
        } else {
            unescaped += ch;
        }
    }
    return unescaped;
}

/**
 * Updates or mounts a tool execution badge in real-time while tool calls and arguments are streaming.
 *
 * @param {HTMLElement} element
 * @param {Object} toolData
 * @param {number} overallStartTime
 */
export function updateStreamingToolBadge(element, toolData, overallStartTime) {
    if (!element || !toolData) return;

    // 1. Auto-collapse thought box the moment tool streaming begins
    element.querySelectorAll(".thought-box").forEach(tb => {
        if (tb.dataset.userToggled !== "open") {
            tb.open = false;
        }
    });

    // 2. Ensure activity wrapper is visible and expanded while tool call streams
    const wrapper = element.querySelector(".activity-wrapper");
    if (wrapper) {
        wrapper.style.display = "block";
        if (!element.dataset.manuallyToggled) {
            wrapper.classList.add("open");
        }
    }

    const toolName = toolData.name || "";
    if (!toolName) return;

    const isWriteTool = ["write_file", "create_file", "write_to_file", "save_file"].includes(toolName);
    const isEditTool = ["replace_file_content", "search_and_replace", "edit_file", "replace_in_file", "str_replace", "multi_replace_file_content"].includes(toolName);

    if (!element._streamingToolBadges) {
        element._streamingToolBadges = new Map();
    }

    const badgeKey = toolData.id || String(toolData.index ?? 0);
    let badgeEl = element._streamingToolBadges.get(badgeKey);

    const accumulatedArgs = toolData.accumulatedArgs || "";
    const partialPath = extractStreamingPath(accumulatedArgs);
    const partialCmd = extractStreamingCommand(accumulatedArgs);
    const partialTaskName = extractStreamingTaskName(accumulatedArgs);
    const diffCounts = extractStreamingDiffCounts(toolName, accumulatedArgs);

    // Update activity status label with real-time diff counter (+N -M) so user sees live counter stream
    const activityLabel = element.querySelector(".activity-label");
    if (activityLabel && overallStartTime) {
        const elapsed = ((Date.now() - overallStartTime) / 1000).toFixed(1);
        let diffSnippet = "";
        if (diffCounts) {
            const parts = [];
            if (diffCounts.adds > 0) parts.push(`+${diffCounts.adds}`);
            if (diffCounts.dels > 0) parts.push(`-${diffCounts.dels}`);
            if (parts.length > 0) diffSnippet = ` (${parts.join(" ")})`;
        }
        if (isWriteTool) {
            const isArtifact = partialPath.startsWith("$ARTIFACTS/") || partialPath.startsWith("${ARTIFACTS}/");
            activityLabel.textContent = isArtifact ? `Writing artifact${diffSnippet} (${elapsed}s)` : `Writing file${diffSnippet} (${elapsed}s)`;
        } else if (isEditTool) {
            activityLabel.textContent = `Editing file${diffSnippet} (${elapsed}s)`;
        } else {
            activityLabel.textContent = `Running ${toolName} (${elapsed}s)`;
        }
    }

    if (!badgeEl) {
        const initialArgs = {
            path: partialPath,
            command: partialCmd,
            task_name: partialTaskName
        };
        badgeEl = addToolBadge(element, toolName, initialArgs);
        badgeEl.classList.add("is-streaming-tool");
        element._streamingToolBadges.set(badgeKey, badgeEl);
    }

    // Always keep search-label dynamically updated
    const labelEl = badgeEl.querySelector(".search-label");
    if (labelEl) {
        if (isWriteTool) {
            const isArtifact = partialPath.startsWith("$ARTIFACTS/") || partialPath.startsWith("${ARTIFACTS}/");
            labelEl.textContent = isArtifact ? "Writing artifact" : "Writing file";
        } else if (isEditTool) {
            labelEl.textContent = "Editing file";
        } else if (toolName === "run_task" || toolName === "run_command") {
            labelEl.textContent = "Running command";
        } else if (toolName === "read_file") {
            labelEl.textContent = "Reading file";
        }
    }

    const queryEl = badgeEl.querySelector(".search-query");
    if (queryEl && partialPath && queryEl.textContent !== partialPath) {
        queryEl.textContent = partialPath;
        queryEl.dataset.full = partialPath;
        queryEl.dataset.compact = partialPath;
    }

    const isCmdTool = toolName === "run_task" || toolName === "run_command" || toolName === "run_python";
    if (isCmdTool && (partialCmd || partialTaskName)) {
        const displayDetail = partialTaskName || partialCmd;
        if (queryEl && displayDetail && queryEl.textContent !== displayDetail) {
            queryEl.textContent = displayDetail;
            queryEl.dataset.full = displayDetail;
            queryEl.dataset.compact = displayDetail;
        }
        if (partialCmd && badgeEl._collapseDiv) {
            let cmdBox = badgeEl._collapseDiv.querySelector(".command-output-cmd");
            let cmdText = badgeEl._collapseDiv.querySelector(".command-cmd-text");
            if (!cmdBox) {
                const pre = badgeEl._collapseDiv.querySelector(".command-output-box pre");
                const resEl = badgeEl._collapseDiv.querySelector(".command-output-res");
                if (pre) {
                    const temp = document.createElement("div");
                    const lines = String(partialCmd).split("\n");
                    const isMulti = lines.length > 3;
                    const compact = isMulti ? lines.slice(0, 3).join("\n") + "\n…" : partialCmd;
                    temp.innerHTML = `<div class="command-output-cmd ${isMulti ? 'is-compact' : ''}" data-full="${escapeHTML(partialCmd)}" data-compact="${escapeHTML(compact)}"><div class="command-cmd-text">${escapeHTML(compact)}</div><button type="button" class="badge-open-pty-btn" title="Open Interactive Terminal (Ctrl+\`)"><i data-lucide="terminal"></i><span>Terminal</span></button>${isMulti ? `<div class="cmd-toggle-row"><button type="button" class="cmd-compact-toggle" aria-expanded="false"><span class="cmd-toggle-label">Expand</span> <span class="cmd-toggle-lines">(${lines.length} lines)</span></button></div>` : ''}</div><hr class="command-output-sep">`;
                    if (resEl) {
                        while (temp.firstChild) pre.insertBefore(temp.firstChild, resEl);
                    } else {
                        while (temp.firstChild) pre.appendChild(temp.firstChild);
                    }
                    cmdBox = badgeEl._collapseDiv.querySelector(".command-output-cmd");
                    cmdText = badgeEl._collapseDiv.querySelector(".command-cmd-text");
                    renderIcons(badgeEl._collapseDiv);
                }
            }
            if (cmdBox) {
                cmdBox.dataset.full = partialCmd;
                cmdBox.dataset.compact = partialCmd;
            }
            if (cmdText && cmdText.textContent !== partialCmd) {
                cmdText.textContent = partialCmd;
            }
            badgeEl._displayCmd = partialCmd;
        }
    }

    if (diffCounts) {
        let statHtml = "";
        if (diffCounts.adds > 0) {
            statHtml += `<span class="badge-diff-stat add">+${diffCounts.adds}</span>`;
        }
        if (diffCounts.dels > 0) {
            statHtml += `<span class="badge-diff-stat del">-${diffCounts.dels}</span>`;
        }
        setBadgeDiffStats(badgeEl, queryEl, statHtml);
    }

    // Live update for write_file code viewer card with smooth in-place streaming (no whole-card destruction or highlight flicker)
    if (toolName === "write_file" && badgeEl._collapseDiv) {
        const streamingCode = extractStreamingContent(accumulatedArgs);
        if (streamingCode && streamingCode !== badgeEl._lastStreamedCode) {
            badgeEl._lastStreamedCode = streamingCode;
            badgeEl._pendingStreamCode = streamingCode;
            badgeEl._pendingStreamPath = partialPath;

            if (!badgeEl._streamRafId) {
                const scheduleUpdate = (typeof requestAnimationFrame === "function")
                    ? requestAnimationFrame
                    : (fn) => setTimeout(fn, 16);

                badgeEl._streamRafId = scheduleUpdate(() => {
                    badgeEl._streamRafId = null;
                    const codeToRender = badgeEl._pendingStreamCode;
                    const pathToRender = badgeEl._pendingStreamPath;
                    const collapseDiv = badgeEl._collapseDiv;
                    if (!collapseDiv) return;

                    const windowEl = collapseDiv.querySelector(".modern-viewer-window");
                    if (windowEl) {
                        const { rowsHtml, lineCount } = renderCodeViewerRowsHtml({
                            code: codeToRender,
                            filePath: pathToRender,
                            startLine: 1,
                            isStreaming: true
                        });
                        const tableEl = windowEl.querySelector(".mv-table");
                        if (tableEl) tableEl.innerHTML = rowsHtml;

                        const statEl = windowEl.querySelector(".mv-stat");
                        if (statEl) statEl.textContent = `${lineCount} lines`;

                        if (pathToRender) {
                            const filenameEl = windowEl.querySelector(".mv-filename");
                            if (filenameEl && filenameEl.title !== pathToRender) {
                                const baseName = pathToRender.split("/").pop() || pathToRender;
                                filenameEl.textContent = baseName;
                                filenameEl.title = pathToRender;
                            }
                        }
                    } else {
                        const collapseInner = collapseDiv.querySelector(".badge-collapse-inner");
                        if (collapseInner) {
                            collapseInner.innerHTML = renderCodeViewerCardHtml({
                                code: codeToRender,
                                filePath: pathToRender,
                                startLine: 1,
                                isStreaming: true
                            });
                            bindDiffViewerCards(collapseInner);
                            renderIcons(collapseInner);
                        }
                    }
                });
            }
        } else if (partialPath) {
            const filenameEl = badgeEl._collapseDiv.querySelector(".mv-filename");
            if (filenameEl && filenameEl.title !== partialPath) {
                const baseName = partialPath.split("/").pop() || partialPath;
                filenameEl.textContent = baseName;
                filenameEl.title = partialPath;
            }
        }
    }
}

/**
 * Synchronizes a pre-mounted streaming tool badge with final execution arguments.
 *
 * @param {HTMLElement} badgeEl
 * @param {string} toolName
 * @param {Object} args
 */
export function syncToolBadgeArgs(badgeEl, toolName, args) {
    if (!badgeEl || !args) return;
    if (badgeEl._streamRafId) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(badgeEl._streamRafId);
        badgeEl._streamRafId = null;
    }
    badgeEl.classList.remove("is-streaming-tool");
    const isFileEditTool = ["replace_file_content", "multi_replace_file_content", "search_and_replace", "edit_file", "replace_in_file", "str_replace"].includes(toolName);
    const config = getToolBadgeConfig(toolName, args);
    const labelEl = badgeEl.querySelector(".search-label");
    const queryEl = badgeEl.querySelector(".search-query");

    if (labelEl && config.label) {
        if (badgeEl.classList && typeof badgeEl.classList.contains === "function" && badgeEl.classList.contains("is-finished")) {
            labelEl.textContent = isFileEditTool ? "Edited file" : config.label;
        } else {
            labelEl.textContent = isFileEditTool ? "Editing file" : (config.runningLabel || config.label);
        }
    }

    let previewIcon = badgeEl.querySelector(".preview-icon");
    const isClassics = (typeof document !== "undefined") && (
        (typeof document.documentElement?.getAttribute === "function" && ["classics", "silica"].includes(document.documentElement.getAttribute("data-ui-style"))) ||
        (document.body?.classList?.contains && (document.body.classList.contains("ui-style-classics") || document.body.classList.contains("ui-style-silica")))
    );
    if (config.isRunTaskWithTitle && !isClassics) {
        if (!previewIcon && labelEl && typeof document !== "undefined" && typeof document.createElement === "function") {
            const span = document.createElement("span");
            span.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-code preview-icon" aria-hidden="true" style="display:inline-block; vertical-align:-2px; margin: 0 4px; opacity:0.8;"><path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/></svg>`;
            labelEl.insertAdjacentElement("afterend", span.firstElementChild);
        }
    } else if (previewIcon) {
        previewIcon.remove();
    }

    if (queryEl && config.compactDetail) {
        queryEl.textContent = config.compactDetail;
        queryEl.dataset.full = config.detail;
        queryEl.dataset.compact = config.compactDetail;
    }

    if (badgeEl._collapseDiv) {
        const cmdStr = args.command || args.CommandLine || args.cmd || args.script || args.code;
        if (cmdStr) {
            let cmdBox = badgeEl._collapseDiv.querySelector(".command-output-cmd");
            let cmdText = badgeEl._collapseDiv.querySelector(".command-cmd-text");
            const cmdLines = String(cmdStr).split("\n");
            const isMulti = cmdLines.length > 3;
            const compact = isMulti ? cmdLines.slice(0, 3).join("\n") + "\n…" : cmdStr;
            if (!cmdBox) {
                const pre = badgeEl._collapseDiv.querySelector(".command-output-box pre");
                const resEl = badgeEl._collapseDiv.querySelector(".command-output-res");
                if (pre) {
                    const temp = document.createElement("div");
                    temp.innerHTML = `<div class="command-output-cmd ${isMulti ? 'is-compact' : ''}" data-full="${escapeHTML(cmdStr)}" data-compact="${escapeHTML(compact)}"><div class="command-cmd-text">${escapeHTML(compact)}</div><button type="button" class="badge-open-pty-btn" title="Open Interactive Terminal (Ctrl+\`)"><i data-lucide="terminal"></i><span>Terminal</span></button>${isMulti ? `<div class="cmd-toggle-row"><button type="button" class="cmd-compact-toggle" aria-expanded="false"><span class="cmd-toggle-label">Expand</span> <span class="cmd-toggle-lines">(${cmdLines.length} lines)</span></button></div>` : ''}</div><hr class="command-output-sep">`;
                    if (resEl) {
                        while (temp.firstChild) pre.insertBefore(temp.firstChild, resEl);
                    } else {
                        while (temp.firstChild) pre.appendChild(temp.firstChild);
                    }
                    cmdBox = badgeEl._collapseDiv.querySelector(".command-output-cmd");
                    cmdText = badgeEl._collapseDiv.querySelector(".command-cmd-text");
                    renderIcons(badgeEl._collapseDiv);
                }
            }
            if (cmdText) {
                cmdText.textContent = compact;
            }
            if (cmdBox) {
                cmdBox.dataset.full = cmdStr;
                cmdBox.dataset.compact = compact;
            }
            badgeEl._displayCmd = cmdStr;
        }
    }
    if (config.diffStatsHtml && queryEl) {
        setBadgeDiffStats(badgeEl, queryEl, config.diffStatsHtml);
    }
    if (config.isArtifact) {
        badgeEl.dataset.artifactPath = args.path;
        badgeEl.classList.add("artifact-badge-item");
    }
    if (isFileEditTool) {
        const editFilePath = args.path || args.Path || args.TargetFile || args.target_file || args.file_path || args.file || "";
        if (editFilePath) {
            badgeEl.classList.add("file-edit-badge", "is-editing");
            badgeEl.dataset.editFile = editFilePath;
        }
    }

    if (badgeEl._collapseDiv) {
        const cmdBox = badgeEl._collapseDiv.querySelector(".command-output-cmd");
        const cmdText = badgeEl._collapseDiv.querySelector(".command-cmd-text");
        if (cmdBox && config.displayCmd) {
            cmdBox.dataset.full = config.displayCmd;
            cmdBox.dataset.compact = config.compactCmd;
            if (config.isCmdMulti) {
                cmdBox.classList.add("is-compact");
            } else {
                cmdBox.classList.remove("is-compact");
            }
        }
        if (cmdText && config.compactCmd) {
            cmdText.textContent = config.compactCmd;
        }
        badgeEl._displayCmd = config.displayCmd;

        if (cmdBox) {
            let toggleRow = cmdBox.querySelector(".cmd-toggle-row");
            if (config.isCmdMulti) {
                if (!toggleRow && typeof document !== "undefined" && typeof document.createElement === "function") {
                    toggleRow = document.createElement("div");
                    toggleRow.className = "cmd-toggle-row";
                    toggleRow.innerHTML = `<button type="button" class="cmd-compact-toggle" aria-expanded="false"><span class="cmd-toggle-label">Expand</span> <span class="cmd-toggle-lines">(${config.cmdLines.length} lines)</span></button>`;
                    cmdBox.appendChild(toggleRow);
                } else {
                    const linesSpan = toggleRow.querySelector(".cmd-toggle-lines");
                    if (linesSpan) linesSpan.textContent = `(${config.cmdLines.length} lines)`;
                }
            } else if (toggleRow) {
                toggleRow.remove();
            }
        }
    }

    if (toolName === "write_file" && badgeEl._collapseDiv) {
        const finalContent = args.content || args.CodeContent || "";
        const filePath = args.path || args.TargetFile || args.file_path || "";
        if (finalContent) {
            badgeEl._lastStreamedCode = finalContent;
            const collapseInner = badgeEl._collapseDiv.querySelector(".badge-collapse-inner");
            if (collapseInner) {
                collapseInner.innerHTML = renderCodeViewerCardHtml({
                    code: finalContent,
                    filePath,
                    startLine: 1
                });
                bindDiffViewerCards(collapseInner);
                renderIcons(collapseInner);
            }
        }
    }
}

/**
 * Displays the persistent artifact or context checkpoint modal dialog.
 */
export async function showCheckpointModal({
    artifactPath = "",
    summaryText = "",
    checkpointNum = 1,
    sliceStartIdx = 0,
    sliceEndIdx = 0,
    tokensSaved = 0
} = {}) {
    let backdrop = document.getElementById("checkpointModalBackdrop");
    if (!backdrop) {
        backdrop = document.createElement("div");
        backdrop.id = "checkpointModalBackdrop";
        backdrop.className = "checkpoint-modal-backdrop";
        backdrop.innerHTML = `
            <div class="checkpoint-modal-dialog" role="dialog" aria-modal="true" aria-labelledby="checkpointModalTitle">
                <div class="checkpoint-modal-header">
                    <div class="checkpoint-modal-title-group">
                        <div class="checkpoint-modal-badge"><i data-lucide="layers"></i> Checkpoint #${checkpointNum}</div>
                        <h3 id="checkpointModalTitle" class="checkpoint-modal-title">Context Checkpoint</h3>
                        <div class="checkpoint-modal-subtitle">Turns ${sliceStartIdx}–${sliceEndIdx} • Saved ~${Math.round(tokensSaved / 1000)}k tokens</div>
                    </div>
                    <div class="checkpoint-modal-actions">
                        <button type="button" class="checkpoint-copy-path-btn" title="Copy Artifact Path" aria-label="Copy artifact path">
                            <i data-lucide="copy"></i>
                        </button>
                        <button type="button" class="checkpoint-modal-close-btn" title="Close" aria-label="Close modal">
                            <i data-lucide="x"></i>
                        </button>
                    </div>
                </div>
                <div class="checkpoint-modal-meta">
                    <span class="checkpoint-path-label"><i data-lucide="file-text"></i> Loading path…</span>
                </div>
                <div class="checkpoint-modal-body markdown-body">
                    <div class="checkpoint-modal-loading">Loading checkpoint artifact…</div>
                </div>
                <div class="checkpoint-modal-footer">
                    <div class="checkpoint-footer-hint">
                        <span>💡 <strong>Deep History Inspection:</strong> The agent and user can read past checkpoints via <code>read_file</code> tool.</span>
                    </div>
                    <button type="button" class="checkpoint-close-footer-btn">Close</button>
                </div>
            </div>
        `;
        document.body.appendChild(backdrop);

        const closeBtn = backdrop.querySelector(".checkpoint-modal-close-btn");
        const footerCloseBtn = backdrop.querySelector(".checkpoint-close-footer-btn");
        const closeModal = () => {
            backdrop.style.display = "none";
            backdrop.classList.remove("open");
        };

        if (closeBtn) closeBtn.addEventListener("click", closeModal);
        if (footerCloseBtn) footerCloseBtn.addEventListener("click", closeModal);
        backdrop.addEventListener("click", (e) => {
            if (e.target === backdrop) closeModal();
        });
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && backdrop.classList.contains("open")) {
                closeModal();
            }
        });
    }

    const titleEl = backdrop.querySelector("#checkpointModalTitle");
    const badgeEl = backdrop.querySelector(".checkpoint-modal-badge");
    const subtitleEl = backdrop.querySelector(".checkpoint-modal-subtitle");
    const pathEl = backdrop.querySelector(".checkpoint-path-label");
    const bodyEl = backdrop.querySelector(".checkpoint-modal-body");
    const copyBtn = backdrop.querySelector(".checkpoint-copy-path-btn");

    const isGenericArtifact = artifactPath && !artifactPath.includes("checkpoint_");
    const fileName = artifactPath ? artifactPath.split("/").pop() : "document.md";

    if (badgeEl) {
        badgeEl.innerHTML = isGenericArtifact 
            ? `<i data-lucide="file-code"></i> Project Artifact` 
            : `<i data-lucide="layers"></i> Checkpoint #${checkpointNum}`;
    }
    if (titleEl) {
        titleEl.textContent = isGenericArtifact 
            ? fileName 
            : `Context Checkpoint #${checkpointNum}`;
    }
    if (subtitleEl) {
        subtitleEl.textContent = isGenericArtifact 
            ? `Persistent Project Document • Saved to $ARTIFACTS/` 
            : `Turns ${sliceStartIdx}–${sliceEndIdx} • Saved ~${Math.round(tokensSaved / 1000)}k tokens`;
    }

    // Resolve full absolute path on disk
    let absolutePath = artifactPath || "";
    const activeChatId = state?.currentChatId;
    const ws = activeChatId && state?.chatSessions?.[activeChatId]?.workspace;
    const defaultFilename = checkpointNum ? `checkpoint_${checkpointNum}.md` : "checkpoint.md";

    if (absolutePath && absolutePath.startsWith("/") && !absolutePath.includes("$ARTIFACTS") && !absolutePath.includes("$SCRATCH")) {
        // Already a clean absolute path
    } else if (ws?.artifactsDir) {
        const rel = absolutePath ? absolutePath.replace(/^\$\{?ARTIFACTS\}?[/\\]?/, "") : defaultFilename;
        absolutePath = `${ws.artifactsDir.replace(/[/\\]+$/, "")}/${rel || defaultFilename}`;
    } else {
        const candidate = absolutePath || `$ARTIFACTS/${defaultFilename}`;
        try {
            const resolveRes = await fetch("/api/file/resolve", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ path: candidate, chatId: activeChatId })
            });
            if (resolveRes.ok) {
                const resolveData = await resolveRes.json();
                if (resolveData?.resolved_path) {
                    absolutePath = resolveData.resolved_path;
                }
            }
        } catch (_) {}
    }

    if (!absolutePath) {
        const root = state?.hostSystemInfo?.storageRoot || (state?.hostSystemInfo?.homedir ? `${state.hostSystemInfo.homedir}/.MultiAI` : "");
        if (root && activeChatId) {
            const d = new Date();
            const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
            const rel = artifactPath ? artifactPath.replace(/^\$\{?ARTIFACTS\}?[/\\]?/, "") : defaultFilename;
            absolutePath = `${root}/chat_conversations/${dateStr}/chats/${activeChatId}/artifacts/${rel || defaultFilename}`;
        } else {
            absolutePath = artifactPath || `$ARTIFACTS/${defaultFilename}`;
        }
    }

    if (pathEl) pathEl.innerHTML = `<i data-lucide="file-text"></i> ${escapeHTML(absolutePath)}`;

    if (copyBtn) {
        copyBtn.onclick = async () => {
            try {
                await navigator.clipboard.writeText(absolutePath);
                copyBtn.innerHTML = '<i data-lucide="check"></i>';
                renderIcons(copyBtn);
                setTimeout(() => {
                    copyBtn.innerHTML = '<i data-lucide="copy"></i>';
                    renderIcons(copyBtn);
                }, 1500);
            } catch (err) {
                console.warn("Could not copy path:", err);
            }
        };
    }

    if (bodyEl) {
        bodyEl.innerHTML = `<div style="color:var(--text-muted, #888); font-style: italic;">Loading checkpoint contents…</div>`;
    }

    renderIcons(backdrop);
    backdrop.style.display = "flex";
    backdrop.classList.add("open");

    // Fetch full markdown content from backend
    let rawContent = "";
    const pathToFetch = absolutePath || artifactPath;
    if (pathToFetch) {
        try {
            const res = await fetch("/api/file/read", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    path: pathToFetch,
                    chatId: state?.currentChatId,
                    numbered: false,
                    end_line: 5000
                })
            });
            if (res.ok) {
                const data = await res.json();
                if (data && data.content) {
                    rawContent = data.content;
                }
                if (data && data.resolved_path) {
                    absolutePath = data.resolved_path;
                    if (pathEl) {
                        pathEl.innerHTML = `<i data-lucide="file-text"></i> ${escapeHTML(absolutePath)}`;
                        renderIcons(pathEl);
                    }
                }
            }
        } catch (e) {
            console.warn("Could not read artifact file over API:", e);
        }
    }

    if (!rawContent && summaryText) {
        rawContent = `# Context Checkpoint #${checkpointNum}\n\n` +
            `**Archived Turns:** ${sliceStartIdx}–${sliceEndIdx}\n` +
            `**Tokens Saved:** ~${Math.round(tokensSaved / 1000)}k\n` +
            `**Artifact File:** \`${absolutePath}\`\n\n` +
            `## Context & Discoveries Briefing\n\n${summaryText}`;
    }

    if (bodyEl) {
        bodyEl.innerHTML = parseMarkdown(rawContent || "No checkpoint artifact content found.");
        bindInteractiveCodeBlocks(bodyEl);
        renderMath(bodyEl);
        renderMermaidInElement(bodyEl);
    }
}

/**
 * Creates and appends a context compaction / checkpoint badge into the message container.
 */
export function addCompactionBadge(element, { messagesCount = 0, tokensBefore = 0 } = {}) {
    const chat = document.getElementById("chat");
    const wrapper = element.querySelector(".activity-wrapper");
    const searchContainer = element.querySelector(".search-items-container");

    if (wrapper) {
        wrapper.style.display = "block";
        if (!element.dataset.manuallyToggled) {
            wrapper.classList.add("open");
        }
    }

    const item = document.createElement("div");
    item.className = "search-badge-item timer-badge clickable-badge compaction-badge-item";
    item.setAttribute("role", "button");
    item.setAttribute("tabindex", "0");
    item.setAttribute("aria-expanded", "false");
    item.setAttribute("aria-label", "Toggle context checkpoint briefing");
    item.setAttribute("aria-live", "polite");

    const compactDetail = `Archiving context slice (~${Math.round(tokensBefore / 1000)}k total tokens)…`;

    item.innerHTML = `
        <div class="search-icon-circle has-timer-ring">
            <svg class="timer-ring-svg" viewBox="0 0 36 36" aria-hidden="true">
                <circle class="timer-ring-bg" cx="18" cy="18" r="17.25" />
                <circle class="timer-ring-bar" cx="18" cy="18" r="17.25" transform="rotate(-90 18 18)" style="stroke-dasharray: 108.39; stroke-dashoffset: 54; animation: timer-ring-spin 1.2s linear infinite; transform-origin: 18px 18px;" />
            </svg>
            <i data-lucide="layers" aria-hidden="true"></i>
        </div>
        <div class="compaction-badge-content">
            <span class="search-label">Checkpoint</span>
            <span class="search-query" data-full="${escapeHTML(compactDetail)}" data-compact="${escapeHTML(compactDetail)}">${escapeHTML(compactDetail)}</span>
            <span class="badge-expand-chevron" aria-hidden="true">${CHEVRON_SVG}</span>
        </div>
    `;

    searchContainer.appendChild(item);

    const collapseDiv = document.createElement("div");
    collapseDiv.className = "badge-collapse";
    collapseDiv.innerHTML = `
        <div class="badge-collapse-inner">
            <div class="command-output-box">
                <pre><div class="command-output-cmd"><div class="command-cmd-text">Context Checkpoint Briefing</div></div><hr class="command-output-sep"><div class="command-output-res">Distilling context briefing and archiving checkpoint…</div></pre>
            </div>
        </div>
    `;
    searchContainer.appendChild(collapseDiv);
    item._collapseDiv = collapseDiv;

    renderIcons(item);
    if (chat) requestScrollToBottom(chat);

    return {
        item,
        collapseDiv,
        update({ status, summaryText, tokensSaved = 0, messagesCount = 0, artifactPath = null, checkpointNum = null, sliceStartIdx = 0, sliceEndIdx = 0, error = null, isEmergencyTrim = false, compactorModel = null }) {
            const ringBar = item.querySelector(".timer-ring-bar");
            if (ringBar) {
                ringBar.style.animation = "none";
            }

            if (status === "completed") {
                item.classList.add("timer-finished");
                if (isEmergencyTrim) {
                    item.classList.add("emergency-trim-badge");
                }

                const labelEl = item.querySelector(".search-label");
                if (labelEl) {
                    labelEl.textContent = isEmergencyTrim
                        ? (checkpointNum ? `Emergency Trim #${checkpointNum}` : "Emergency Trim")
                        : (checkpointNum ? `Checkpoint #${checkpointNum}` : "Checkpoint");
                }

                const queryEl = item.querySelector(".search-query");
                const savedStr = tokensSaved > 0 ? `Saved ~${Math.round(tokensSaved / 1000)}k tokens` : `Distilled`;
                const finalDesc = sliceEndIdx > 0
                    ? `${isEmergencyTrim ? "Emergency Trimmed" : "Archived"} Turns ${sliceStartIdx}–${sliceEndIdx} (${savedStr})`
                    : `Reduced ${messagesCount} turns (${savedStr})`;
                if (queryEl) {
                    queryEl.textContent = finalDesc;
                    queryEl.dataset.full = finalDesc;
                    queryEl.dataset.compact = finalDesc;
                }

                const modelSuffix = compactorModel ? ` (via ${compactorModel})` : "";
                const cmdTitle = collapseDiv.querySelector(".command-cmd-text");
                if (cmdTitle) {
                    cmdTitle.textContent = isEmergencyTrim
                        ? `Emergency Checkpoint #${checkpointNum || 1}${modelSuffix} (Turns ${sliceStartIdx}–${sliceEndIdx}, ${savedStr})`
                        : `Checkpoint #${checkpointNum || 1} Briefing${modelSuffix} (Turns ${sliceStartIdx}–${sliceEndIdx}, ${savedStr})`;
                }

                const resEl = collapseDiv.querySelector(".command-output-res");
                if (resEl && summaryText) {
                    resEl.textContent = summaryText;
                }

                // Store metadata on dataset for persistence
                item.dataset.artifactPath = artifactPath || "";
                item.dataset.checkpointNum = String(checkpointNum || 1);
                item.dataset.sliceStart = String(sliceStartIdx || 0);
                item.dataset.sliceEnd = String(sliceEndIdx || 0);
                item.dataset.tokensSaved = String(tokensSaved || 0);
                if (compactorModel) {
                    item.dataset.compactorModel = String(compactorModel);
                }

                const fileName = artifactPath ? artifactPath.split("/").pop() : `checkpoint_${Date.now()}.md`;

                let actionContainer = item.querySelector(".checkpoint-badge-actions");
                if (!actionContainer) {
                    actionContainer = document.createElement("span");
                    actionContainer.className = "checkpoint-badge-actions";
                    item.querySelector(".compaction-badge-content")?.appendChild(actionContainer);
                }
                actionContainer.innerHTML = `
                    <button type="button" class="checkpoint-view-btn" data-path="${escapeHTML(artifactPath || '')}" data-checkpoint-num="${checkpointNum || 1}" data-slice-start="${sliceStartIdx}" data-slice-end="${sliceEndIdx}" data-tokens-saved="${tokensSaved}" title="View checkpoint artifact modal" aria-label="View checkpoint artifact">
                        <i data-lucide="file-text"></i>
                        <span>${escapeHTML(fileName)}</span>
                        <span class="checkpoint-pill-tag">View</span>
                    </button>
                `;

                if (artifactPath) {
                    let noteEl = collapseDiv.querySelector(".command-output-artifact-note");
                    if (!noteEl) {
                        noteEl = document.createElement("div");
                        noteEl.className = "command-output-artifact-note";
                        collapseDiv.querySelector(".badge-collapse-inner pre")?.appendChild(noteEl);
                    }
                    noteEl.innerHTML = `
                        <div>
                            <span class="checkpoint-note-label">Permanent Snapshot:</span>
                            <code class="checkpoint-artifact-link" data-path="${escapeHTML(artifactPath)}" data-checkpoint-num="${checkpointNum || 1}" data-slice-start="${sliceStartIdx}" data-slice-end="${sliceEndIdx}" data-tokens-saved="${tokensSaved}" title="Click to view">${escapeHTML(artifactPath)}</code>
                        </div>
                        <button type="button" class="checkpoint-open-doc-btn" data-path="${escapeHTML(artifactPath)}" data-checkpoint-num="${checkpointNum || 1}" data-slice-start="${sliceStartIdx}" data-slice-end="${sliceEndIdx}" data-tokens-saved="${tokensSaved}">Open Document</button>
                    `;
                }

                renderIcons(item);
                renderIcons(collapseDiv);
            } else if (status === "failed") {
                item.classList.add("timer-finished");

                const labelEl = item.querySelector(".search-label");
                if (labelEl) labelEl.textContent = "Checkpoint";

                const queryEl = item.querySelector(".search-query");
                if (queryEl) {
                    const failText = error ? `Skipped (${error})` : `Skipped — maintained full context`;
                    queryEl.textContent = failText;
                    queryEl.dataset.full = failText;
                    queryEl.dataset.compact = failText;
                }

                const resEl = collapseDiv.querySelector(".command-output-res");
                if (resEl) {
                    resEl.textContent = error || "Checkpoint skipped. Context maintained without changes.";
                }
            }
            saveCurrentChatState();
            if (chat) requestScrollToBottom(chat);
        }
    };
}

/**
 * Appends reasoning / thought traces into the chat stream.
 */
export function addThoughtTrace(element, text) {
    if (!text || !text.trim()) return null;
    const chat = document.getElementById("chat");
    const wrapper = element.querySelector(".activity-wrapper");
    const searchContainer = element.querySelector(".search-items-container");
    const preSearchContent = element.querySelector(".pre-search-content");

    const { thoughtHtml, content } = extractThoughtAndContent(text);

    // If active streaming thought element was already placed in searchContainer for this round,
    // finalize it instead of appending a duplicate
    let item = element._activeRoundThoughtEl;
    if (item && item.parentNode !== searchContainer) {
        item = null;
        element._activeRoundThoughtEl = null;
    }

    if (wrapper) {
        wrapper.style.display = "block";
        if (!element.dataset.manuallyToggled) {
            wrapper.classList.add("open");
        }
    }

    let renderedHtml = "";
    if (thoughtHtml) {
        renderedHtml += thoughtHtml;
    }
    const commentary = (content || "").trim();
    if (commentary) {
        renderedHtml += (renderedHtml ? "<br>" : "") + parseMarkdown(commentary);
    }
    if (!renderedHtml.trim()) return null;

    if (!item) {
        item = document.createElement("div");
        item.className = "activity-thought-item";

        // Insert before streaming tool badges of this round if present
        let insertRef = null;
        if (element._streamingToolBadges && element._streamingToolBadges.size > 0) {
            for (const badge of element._streamingToolBadges.values()) {
                if (badge && badge.parentNode === searchContainer) {
                    insertRef = badge;
                    break;
                }
            }
        }

        if (insertRef) {
            searchContainer.insertBefore(item, insertRef);
        } else {
            searchContainer.appendChild(item);
        }
    } else {
        item.classList.remove("streaming");
        element._activeRoundThoughtEl = null;
    }

    item.innerHTML = renderedHtml;
    wrapTablesForScroll(item);

    // When reasoning belongs in the activity timeline above tool calls,
    // ensure the top thought box (first block) does not keep a stale/duplicate copy
    if (preSearchContent && preSearchContent.innerHTML.trim()) {
        preSearchContent.innerHTML = "";
        element._lastRenderedThought = "";
    }
    requestScrollToBottom(chat);
    return item;
}

/**
 * Adds a thought trace to the activity area, with change detection to avoid flicks.
 * Returns the item element (or null if text is empty).
 */
export function addThoughtTraceWithDetection(element, text) {
    const existing = element._activeRoundThoughtEl || element.querySelector(".activity-thought-item:last-child");
    if (existing) {
        const currentText = existing.innerHTML;
        const { thoughtHtml, content } = extractThoughtAndContent(text);
        let renderedHtml = "";
        if (thoughtHtml) renderedHtml += thoughtHtml;
        const commentary = (content || "").trim();
        if (commentary) renderedHtml += (renderedHtml ? "<br>" : "") + parseMarkdown(commentary);
        if (renderedHtml.trim() === currentText) return null; // No change
    }
    return addThoughtTrace(element, text);
}

/**
 * Automatically wraps long reasoning thought blocks into collapsible containers.
 */
export function wrapHugeThoughts(root) {
    if (!root) return;

    // Check .activity-thought-item
    root.querySelectorAll(".activity-thought-item").forEach(item => {
        if (item.classList.contains("thought-collapsible") || item.querySelector(".thought-collapsed-body")) return;
        const text = item.textContent || "";
        if (text.length > 350 || text.split("\n").length > 5) {
            item.classList.add("thought-collapsible");
            item.innerHTML = `
                <div class="thought-collapsed-body">
                    ${item.innerHTML}
                </div>
                <button type="button" class="thought-expand-btn" aria-expanded="false">
                    <span class="thought-expand-icon" aria-hidden="true">…</span> expand
                </button>
            `;
        }
    });

    // Also check pre-search-content thought boxes
    root.querySelectorAll(".thought-box .thought-content").forEach(contentEl => {
        if (contentEl.classList.contains("thought-collapsible") || contentEl.querySelector(".thought-collapsed-body")) return;
        const text = contentEl.textContent || "";
        if (text.length > 400 || text.split("\n").length > 6) {
            contentEl.classList.add("thought-collapsible");
            contentEl.innerHTML = `
                <div class="thought-collapsed-body">
                    ${contentEl.innerHTML}
                </div>
                <button type="button" class="thought-expand-btn" aria-expanded="false">
                    <span class="thought-expand-icon" aria-hidden="true">…</span> expand
                </button>
            `;
        }
    });
}

/**
 * Finalizes file edit badges in a container (transitions from active 'Editing' to 'Edited file' / 'Multi-edited file').
 */
export function finalizeFileEditBadges(container) {
    if (!container) return;
    const badges = container.querySelectorAll(".search-badge-item.file-edit-badge.is-editing");
    badges.forEach(badge => {
        badge.classList.remove("is-editing");
        const labelEl = badge.querySelector(".search-label");
        if (labelEl) {
            const count = badge._editCount || (badge._editSteps ? badge._editSteps.length : 1);
            labelEl.textContent = count > 1 ? "Multi-edited file" : "Edited file";
        }
    });
}

/**
 * Creates and appends an autonomous wake-up badge at the top of the AI model message section.
 */
export function addWakeupBadge(element, { taskName, duration, isTimer, exitCode, stdout, stderr, taskId } = {}) {
    if (!element) return null;
    const wrapper = element.querySelector(".activity-wrapper");
    const searchContainer = element.querySelector(".search-items-container");
    if (wrapper) {
        wrapper.style.display = "block";
        if (!element.dataset.manuallyToggled) {
            wrapper.classList.add("open");
        }
    }
    if (!searchContainer) return null;

    const hasOutput = Boolean((stdout && stdout.trim()) || (stderr && stderr.trim()));
    const item = document.createElement("div");
    item.className = "search-badge-item timer-badge timer-finished" + (hasOutput ? " clickable-badge" : "");

    let mainText = "";
    if (isTimer) {
        mainText = taskName ? `Timer for task ${taskName} has expired` : `Timer has expired`;
    } else {
        const nameStr = taskName || taskId || "task";
        const durStr = duration ? `. Took ${duration}s` : "";
        mainText = `Task ${nameStr} has finished${durStr}`;
    }

    item.innerHTML = `
        <div class="search-icon-circle has-timer-ring">
            <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-clock" aria-hidden="true" style="opacity: 0.6;"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        </div>
        <div>
            <span class="search-label wakeup-label" style="color: var(--text-tertiary, #94a3b8); font-size: 13px; font-weight: 400;">${escapeHTML(mainText)}</span>
            ${hasOutput ? `<span class="badge-expand-chevron" aria-hidden="true">${CHEVRON_SVG}</span>` : ''}
        </div>
    `;

    searchContainer.appendChild(item);

    if (hasOutput) {
        const collapseDiv = document.createElement("div");
        collapseDiv.className = "badge-collapse";
        collapseDiv.style.display = "none";
        collapseDiv.innerHTML = `
            <div class="badge-collapse-inner">
                <div class="command-output-box">
                    <pre><div class="command-output-res">${escapeHTML((stdout || "") + (stderr ? "\n" + stderr : ""))}</div></pre>
                </div>
            </div>
        `;
        searchContainer.appendChild(collapseDiv);

        item.setAttribute("role", "button");
        item.setAttribute("tabindex", "0");
        item.setAttribute("aria-expanded", "false");

        const toggle = () => {
            item.classList.toggle("open");
            const isOpen = item.classList.contains("open");
            item.setAttribute("aria-expanded", isOpen ? "true" : "false");
            collapseDiv.style.display = isOpen ? "block" : "none";
        };

        item.addEventListener("click", toggle);
        item.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                toggle();
            }
        });
    }

    return item;
}


