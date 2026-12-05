/**
 * Background Task Watcher & Autonomous Wake-Up Dispatcher
 * ========================================================
 * Monitors detached background tasks and timers without blocking the UI.
 * When a background task exits or a timer expires, automatically re-awakens
 * the AI agent in a new conversational turn to deliver results.
 */
import { state } from "../../state.js";
import { saveStoredChats } from "../../services/storage.js";
import { createAIMessageShell, forceReengageAutoScroll, addWakeupBadge } from "../../components/chat-ui.js";
import { updateSendButtonState } from "../../components/composer.js";
import { renderChatList } from "../../components/side-panel.js";
import { escapeHTML } from "../../utils/dom.js";
import { cleanTerminalScreen } from "./term-emulator.js";

const STORAGE_KEY = "multiai_active_task_watches";
let watcherInterval = null;
let turnRunnerFn = null;
const pendingNotifications = new Map(); // chatId -> Array<{ text, badgeInfo, queuedAt }>

export function drainPendingNotifications(chatId) {
    if (!chatId) return [];
    const items = pendingNotifications.get(chatId) || [];
    pendingNotifications.delete(chatId);
    return items;
}

function wrapSystemNotification(event, attrs = {}, body = "") {
    const attrStr = Object.entries({ source: "runtime", event, ...attrs })
        .filter(([, v]) => v !== null && v !== undefined && v !== "")
        .map(([k, v]) => `${k}="${String(v).replace(/"/g, "'")}"`)
        .join(" ");
    return `<system-notification ${attrStr}>\n${body}\n</system-notification>`;
}

export function formatGroupedNotification(items) {
    if (!items || items.length === 0) return null;
    if (items.length === 1) {
        return { text: items[0].text, badgeInfo: items[0].badgeInfo || {} };
    }
    const text = `<system-notification source="runtime" event="batch" count="${items.length}">\n` +
        items.map((it, idx) => `<!-- item ${idx + 1} -->\n${it.text}`).join("\n\n") +
        `\n</system-notification>`;
    const badgeInfo = {
        taskName: `${items.length} notifications`,
        taskId: null,
        duration: 0,
        isTimer: items.every(i => Boolean(i.badgeInfo?.isTimer))
    };
    return { text, badgeInfo };
}

export function flushPendingNotifications(chatId) {
    if (!chatId || !state.chatSessions?.[chatId] || !turnRunnerFn) return;
    if (state.activeGenerations[chatId]?.isGenerating) return;
    const pending = drainPendingNotifications(chatId);
    if (pending.length === 0) return;
    const grouped = formatGroupedNotification(pending);
    if (grouped) {
        triggerTaskNotificationTurn(chatId, grouped.text, grouped.badgeInfo);
    }
}

function formatWallClock(ms) {
    return new Date(ms || Date.now()).toLocaleString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        hour12: true
    });
}

function matchField(expr, val, min, max) {
    if (!expr || expr === "*") return true;
    for (const part of expr.split(",")) {
        if (part.includes("/")) {
            const [range, stepStr] = part.split("/");
            const step = parseInt(stepStr, 10);
            if (!step || step <= 0) continue;
            let start = min;
            let end = max;
            if (range !== "*") {
                if (range.includes("-")) {
                    const [s, e] = range.split("-").map(Number);
                    start = s; end = e;
                } else {
                    start = parseInt(range, 10);
                }
            }
            if (val >= start && val <= end && (val - start) % step === 0) {
                return true;
            }
        } else if (part.includes("-")) {
            const [s, e] = part.split("-").map(Number);
            if (val >= s && val <= e) return true;
        } else {
            if (parseInt(part, 10) === val) return true;
        }
    }
    return false;
}

/**
 * Evaluates standard 5-field cron expression: (minute hour dom month dow).
 */
export function matchesCron(cronExpr, date = new Date()) {
    if (!cronExpr || typeof cronExpr !== "string") return false;
    const parts = cronExpr.trim().split(/\s+/);
    if (parts.length !== 5) return false;

    const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = parts;
    return (
        matchField(minExpr, date.getMinutes(), 0, 59) &&
        matchField(hourExpr, date.getHours(), 0, 23) &&
        matchField(domExpr, date.getDate(), 1, 31) &&
        matchField(monthExpr, date.getMonth() + 1, 1, 12) &&
        matchField(dowExpr, date.getDay(), 0, 6)
    );
}

/**
 * Registers the agent execution function (runAgent) to avoid circular imports.
 */
export function registerAgentRunner(fn) {
    turnRunnerFn = fn;
}

/**
 * Retrieves all stored active background watches.
 */
function getActiveWatches() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch (_) {
        return [];
    }
}

/**
 * Persists the active background watches array.
 */
function saveActiveWatches(watches) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(watches));
    } catch (_) {}
}

/**
 * Adds a background task, timer, or recurring cron job to the autonomous watcher.
 */
export function watchBackgroundTask({
    chatId,
    taskId = null,
    time = 60,
    cronExpression = null,
    maxIterations = null,
    isDaemon = false,
    exactTiming = false,
    timerCondition = "never",
    wakeOn = "exit",
    prompt = null,
    endResponse = null,
    reason = "",
    statusMessage = ""
}) {
    if (!chatId) return;

    const watches = getActiveWatches();
    // Prevent duplicate watcher entries for the same task in the same chat
    const filtered = watches.filter(w => !(w.chatId === chatId && w.taskId === taskId && taskId !== null));

    filtered.push({
        id: `watch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        chatId,
        taskId,
        time: parseFloat(time) || 0,
        cronExpression: cronExpression ? cronExpression.trim() : null,
        maxIterations: maxIterations ? parseInt(maxIterations, 10) : null,
        iterationCount: 0,
        isDaemon: Boolean(isDaemon),
        exactTiming: Boolean(exactTiming),
        timerCondition: timerCondition || (wakeOn === "never" ? "never" : (taskId ? taskId : "any")),
        wakeOn,
        prompt: prompt || endResponse,
        endResponse: prompt || endResponse,
        reason,
        statusMessage,
        startedAt: Date.now(),
        lastFiredMinute: null
    });

    saveActiveWatches(filtered);
    ensureWatcherRunning();
    try {
        document.dispatchEvent(new CustomEvent("runningTasksUpdated"));
    } catch (_) {}
}

/**
 * Dispatches an autonomous agent turn with the task completion notification.
 */
export async function triggerTaskNotificationTurn(chatId, notificationText, badgeInfo = {}) {
    if (!chatId || !state.chatSessions[chatId] || !turnRunnerFn) return;

    // If generation is already active on this chat, queue it for the next round (or grouped flush when idle)
    if (state.activeGenerations[chatId]?.isGenerating) {
        const list = pendingNotifications.get(chatId) || [];
        const isDup = badgeInfo?.taskId
            ? list.some(it => it.badgeInfo?.taskId === badgeInfo.taskId && it.text === notificationText)
            : list.some(it => it.text === notificationText);
        if (!isDup) {
            list.push({ text: notificationText, badgeInfo, queuedAt: Date.now() });
            pendingNotifications.set(chatId, list);
        }
        return;
    }

    // Group any already-queued notifications with this one into a single turn
    const queued = drainPendingNotifications(chatId);
    if (queued.length > 0) {
        queued.push({ text: notificationText, badgeInfo, queuedAt: Date.now() });
        const grouped = formatGroupedNotification(queued);
        notificationText = grouped.text;
        badgeInfo = grouped.badgeInfo;
    }

    state.activeGenerations[chatId] = {
        chatId,
        isGenerating: true,
        abortRequested: false,
        abortController: new AbortController(),
        sleepResolve: null
    };

    updateSendButtonState(true);
    renderChatList();

    const isCurrentChat = (state.currentChatId === chatId);
    const chatContainer = document.getElementById("chat");
    let currentAIMessage;

    if (isCurrentChat && chatContainer) {
        currentAIMessage = createAIMessageShell();
        addWakeupBadge(currentAIMessage, badgeInfo);
        forceReengageAutoScroll(chatContainer);
    } else {
        currentAIMessage = document.createElement("div");
    }

    try {
        await turnRunnerFn(notificationText, currentAIMessage, chatId, [], badgeInfo);
    } catch (err) {
        console.error("[TASK WATCHER] Failed running notification turn:", err);
    } finally {
        if (state.activeGenerations[chatId]) {
            delete state.activeGenerations[chatId];
        }
        updateSendButtonState(false);
        setTimeout(() => flushPendingNotifications(chatId), 50);
    }
}

/**
 * Single polling tick checking all monitored background tasks and timers.
 */
async function checkWatchesTick() {
    const watches = getActiveWatches();
    if (watches.length === 0) {
        if (watcherInterval) {
            clearInterval(watcherInterval);
            watcherInterval = null;
        }
        return;
    }

    const remainingWatches = [];
    const tickNotifications = new Map(); // chatId -> Array<{ text, badgeInfo }>
    const queueTickNotification = (cid, text, badgeInfo) => {
        if (!cid) return;
        const arr = tickNotifications.get(cid) || [];
        arr.push({ text, badgeInfo });
        tickNotifications.set(cid, arr);
    };

    for (const watch of watches) {
        const { chatId, taskId, time, startedAt, endResponse, reason } = watch;

        // Chat was deleted or is no longer loaded: drop the watch instead of firing it
        if (!state.chatSessions || !state.chatSessions[chatId]) continue;

        const elapsedSec = (Date.now() - startedAt) / 1000;

        // 1. Cron Expression Evaluation
        if (watch.cronExpression) {
            const currentMinuteKey = Math.floor(Date.now() / 60000);
            if (watch.lastFiredMinute !== currentMinuteKey && matchesCron(watch.cronExpression, new Date())) {
                watch.lastFiredMinute = currentMinuteKey;
                watch.iterationCount = (watch.iterationCount || 0) + 1;
                const iterationInfo = watch.maxIterations ? ` (${watch.iterationCount}/${watch.maxIterations})` : ` (#${watch.iterationCount})`;
                const rawCron = watch.prompt || watch.endResponse || `Cron '${watch.cronExpression}' triggered${iterationInfo}.`;
                const notifyMsg = wrapSystemNotification("cron_triggered", {
                    cron: watch.cronExpression,
                    iteration: watch.iterationCount,
                    triggered_at: formatWallClock(Date.now())
                }, rawCron);
                const badgeInfo = {
                    taskName: `Cron: ${watch.cronExpression}`,
                    taskId: null,
                    duration: 0,
                    isTimer: true
                };
                queueTickNotification(chatId, notifyMsg, badgeInfo);

                if (watch.maxIterations && watch.iterationCount >= watch.maxIterations) {
                    continue; // Reached max iterations, stop
                }
            }
            remainingWatches.push(watch);
            continue;
        }

        // 2. Monitored Background Task or Timer with TimerCondition
        if (taskId) {
            try {
                const res = await fetch(`/api/task/stdout/${encodeURIComponent(taskId)}`);
                if (res.status === 404) {
                    // Task no longer exists (e.g. terminal daemon restarted) — fire a notification
                    // so the user knows something happened, even if we lost the final output
                    const elapsedSec = (Date.now() - watch.startedAt) / 1000;
                    const rawLost = watch.prompt || watch.endResponse ||
                        `Task '${taskId}' (${watch.reason || "background job"}) was interrupted and could not be verified. ` +
                        `It may have completed or failed while the browser was closed.`;
                    const notifyMsg = wrapSystemNotification("task_lost", {
                        task_id: taskId,
                        started_at: formatWallClock(watch.startedAt),
                        ended_at: formatWallClock(Date.now())
                    }, rawLost);
                    const badgeInfo = {
                        taskName: watch.reason || taskId,
                        taskId,
                        duration: elapsedSec.toFixed(1),
                        isTimer: false,
                        error: "Task was lost (daemon restarted or connection interrupted)"
                    };
                    queueTickNotification(chatId, notifyMsg, badgeInfo);
                    continue;
                }
                if (res.ok) {
                    const data = await res.json();
                    if (data && data.running === false) {
                        // Task completed!
                        const exitCode = data.exit_code ?? 0;
                        const stdout = cleanTerminalScreen(data.stdout || "").trim();
                        const stderr = cleanTerminalScreen(data.stderr || "").trim();
                        const duration = data.elapsed_seconds || elapsedSec.toFixed(1);

                        // If timerCondition is 'never', ignore early exit and wait full duration
                        if (watch.timerCondition === "never" && time > 0 && elapsedSec < time) {
                            remainingWatches.push(watch);
                            continue;
                        }

                        let rawBody = watch.prompt || watch.endResponse || `Task '${taskId}' (${reason || "background job"}) completed with exit code ${exitCode} after ${duration}s.`;
                        if (!watch.prompt) {
                            if (stdout) rawBody += `\n\nStandard Output:\n\`\`\`\n${stdout.slice(0, 3000)}\n\`\`\``;
                            if (stderr) rawBody += `\n\nStandard Error:\n\`\`\`\n${stderr.slice(0, 1500)}\n\`\`\``;
                        }
                        const notifyMsg = wrapSystemNotification("task_completed", {
                            task_id: taskId,
                            exit_code: exitCode,
                            duration: `${duration}s`,
                            started_at: formatWallClock(watch.startedAt),
                            ended_at: formatWallClock(Date.now())
                        }, rawBody);

                        const taskName = reason || taskId;
                        const badgeInfo = {
                            taskName,
                            taskId,
                            duration,
                            exitCode,
                            isTimer: false,
                            stdout,
                            stderr
                        };

                        queueTickNotification(chatId, notifyMsg, badgeInfo);
                        continue;
                    }
                }
            } catch (_) {}

            // If a timeout was set and has elapsed while task is still running
            if (time > 0 && elapsedSec >= time) {
                const rawTimeout = watch.prompt || watch.endResponse || `Monitored task '${taskId}' (${reason || "background job"}) has reached its observation limit of ${time}s and is still running in the background.`;
                const notifyMsg = wrapSystemNotification("task_timeout", {
                    task_id: taskId,
                    duration: `${time}s`,
                    started_at: formatWallClock(watch.startedAt),
                    ended_at: formatWallClock(Date.now())
                }, rawTimeout);
                const taskName = reason || taskId;
                const badgeInfo = {
                    taskName,
                    taskId,
                    duration: time,
                    isTimer: true
                };
                queueTickNotification(chatId, notifyMsg, badgeInfo);
                continue;
            }
        } else {
            // Pure timer
            if (elapsedSec >= time) {
                const rawTimer = watch.prompt || watch.endResponse || `Scheduled timer (${time}s${reason ? ` for ${reason}` : ""}) has completed.`;
                const notifyMsg = wrapSystemNotification("timer_completed", {
                    duration: `${time}s`,
                    reason: reason || "",
                    started_at: formatWallClock(watch.startedAt),
                    ended_at: formatWallClock(Date.now())
                }, rawTimer);
                const taskName = reason || (taskId ? `task ${taskId}` : "Schedule timer");
                const badgeInfo = {
                    taskName,
                    taskId,
                    duration: time,
                    isTimer: true
                };
                queueTickNotification(chatId, notifyMsg, badgeInfo);
                continue;
            }
        }

        // Still active
        remainingWatches.push(watch);
    }

    saveActiveWatches(remainingWatches);

    for (const [cid, items] of tickNotifications.entries()) {
        const grouped = formatGroupedNotification(items);
        if (grouped) {
            triggerTaskNotificationTurn(cid, grouped.text, grouped.badgeInfo);
        }
    }
    try {
        document.dispatchEvent(new CustomEvent("runningTasksUpdated"));
    } catch (_) {}
}

/**
 * Ensures the monitoring polling interval is running.
 */
function ensureWatcherRunning() {
    if (!watcherInterval) {
        watcherInterval = setInterval(checkWatchesTick, 2500);
    }
}

/**
 * Drops watches left over from earlier sessions that must never fire on startup:
 * watches for chats that no longer exist, one-shot timers that already elapsed while
 * the page was closed, and exhausted recurring schedules.
 */
function pruneRestoredWatches(watches) {
    const now = Date.now();
    const knownChats = Object.keys(state.chatSessions || {});
    const chatSet = new Set(knownChats);

    return watches.filter((w) => {
        if (!w || !w.chatId) return false;
        // Only drop for unknown chats when sessions actually loaded, so a loading
        // race can never wipe every watch.
        if (chatSet.size > 0 && !chatSet.has(w.chatId)) return false;

        if (w.cronExpression) {
            if (w.maxIterations && (w.iterationCount || 0) >= w.maxIterations) return false;
            return true;
        }

        const time = Number(w.time) || 0;
        const startedAt = Number(w.startedAt) || 0;

        // Task watches are verified against the server below
        if (w.taskId) return true;

        // One-shot timer already expired before this page loaded: stale, do not fire
        if (time > 0 && now - startedAt >= time * 1000) return false;

        return true;
    });
}

/**
 * Initializes the task watcher on application startup.
 * Restored watches are validated before monitoring resumes so stale timers and
 * schedules from previous sessions never fire a burst of notifications on load.
 */
export function initTaskWatcher() {
    const watches = getActiveWatches();
    if (watches.length === 0) return;

    const restored = pruneRestoredWatches(watches);

    // Restored task watches are trusted only while their task is still running on the
    // server; finished or vanished tasks must never produce a stale notification turn.
    const taskWatches = restored.filter((w) => w.taskId && !w.cronExpression);
    if (taskWatches.length === 0) {
        saveActiveWatches(restored);
        ensureWatcherRunning();
        return;
    }

    Promise.all(taskWatches.map(async (w) => {
        try {
            const res = await fetch(`/api/task/stdout/${encodeURIComponent(w.taskId)}`);
            if (res.status === 404) {
                // Task no longer exists — fire notification so user knows something happened
                const elapsedSec = (Date.now() - w.startedAt) / 1000;
                const notifyMsg = w.prompt || w.endResponse || 
                    `[Background Task Lost]: Task '${w.taskId}' (${w.reason || "background job"}) was interrupted and could not be verified. ` +
                    `It may have completed or failed while the browser was closed.`;
                const badgeInfo = {
                    taskName: w.reason || w.taskId,
                    taskId: w.taskId,
                    duration: elapsedSec.toFixed(1),
                    isTimer: false,
                    error: "Task was lost (daemon restarted or connection interrupted)"
                };
                triggerTaskNotificationTurn(w.chatId, notifyMsg, badgeInfo);
                return { id: w.id, keep: false };
            }
            if (!res.ok) return { id: w.id, keep: false };
            const data = await res.json();
            return { id: w.id, keep: Boolean(data && data.running === true) };
        } catch (_) {
            // Transient network failure: keep the watch rather than lose a live task
            return { id: w.id, keep: true };
        }
    })).then((results) => {
        const keepIds = new Set(results.filter((r) => r.keep).map((r) => r.id));
        const keep = restored.filter((w) => !w.taskId || w.cronExpression || keepIds.has(w.id));
        saveActiveWatches(keep);
        if (keep.length > 0) ensureWatcherRunning();
        try {
            document.dispatchEvent(new CustomEvent("runningTasksUpdated"));
        } catch (_) {}
    });
}
