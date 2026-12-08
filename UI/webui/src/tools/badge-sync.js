/**
 * Badge Synchronization & UI Presentation for Tool Executions
 */
import { renderIcons } from "../utils/icons.js";
import { escapeHTML } from "../utils/dom.js";
import { renderDiffCardHtml, renderCodeViewerCardHtml, bindDiffViewerCards } from "../components/diff-viewer.js";
import { deriveCommandTag } from "../components/chat-tool-badges.js";
import { parseTerminalAnsi } from "./terminal/term-emulator.js";

/**
 * Streams terminal command output smoothly into .command-output-res with a terminal cursor.
 */
export function streamTerminalOutput(resEl, fullText) {
    if (!resEl) return;
    const cleanText = (fullText || "").trim();
    if (!cleanText) {
        resEl.textContent = "(Executed with no standard output)";
        return;
    }

    if (resEl._streamTimer) {
        clearInterval(resEl._streamTimer);
        resEl._streamTimer = null;
    }

    const pre = resEl.closest("pre");
    resEl.innerHTML = `<span class="terminal-stream-text"></span><span class="terminal-stream-cursor">█</span>`;
    const textSpan = resEl.querySelector(".terminal-stream-text");
    const cursorSpan = resEl.querySelector(".terminal-stream-cursor");

    // Allow user click to instantly finish stream
    const onSkip = () => {
        if (resEl._streamTimer) {
            clearInterval(resEl._streamTimer);
            resEl._streamTimer = null;
            resEl.innerHTML = parseTerminalAnsi(cleanText);
            if (pre) pre.scrollTop = pre.scrollHeight;
        }
    };
    resEl.addEventListener("click", onSkip, { once: true });

    // If text contains interactive control codes (\r, ANSI colors), render full terminal state
    const hasAnsi = cleanText.includes("\x1b") || cleanText.includes("\u001b") || /\[\d+m/.test(cleanText) || cleanText.includes("\r");
    if (hasAnsi) {
        if (textSpan) textSpan.innerHTML = parseTerminalAnsi(cleanText);
        if (cursorSpan) {
            cursorSpan.classList.add("settled");
            setTimeout(() => {
                if (cursorSpan && cursorSpan.parentNode) cursorSpan.remove();
            }, 800);
        }
        if (pre) pre.scrollTop = pre.scrollHeight;
        return;
    }

    const totalLen = cleanText.length;
    // Target 250ms - 750ms total streaming duration for snappy feel
    const targetDurationMs = Math.min(750, Math.max(250, totalLen * 2));
    const intervalMs = 16;
    const totalFrames = Math.max(1, Math.floor(targetDurationMs / intervalMs));
    const charsPerFrame = Math.max(1, Math.ceil(totalLen / totalFrames));

    let curIdx = 0;

    resEl._streamTimer = setInterval(() => {
        curIdx += charsPerFrame;
        if (curIdx >= totalLen) {
            curIdx = totalLen;
            clearInterval(resEl._streamTimer);
            resEl._streamTimer = null;
            if (textSpan) textSpan.innerHTML = parseTerminalAnsi(cleanText);
            if (cursorSpan) {
                cursorSpan.classList.add("settled");
                setTimeout(() => {
                    if (cursorSpan && cursorSpan.parentNode) {
                        cursorSpan.remove();
                    }
                }, 1000);
            }
        } else {
            if (textSpan) textSpan.textContent = cleanText.slice(0, curIdx);
        }

        if (pre) {
            pre.scrollTop = pre.scrollHeight;
        }
    }, intervalMs);
}

/**
 * Initializes visual timers and indicators on tool badge start.
 */
export function onToolStart(name, args, badgeEl) {
    if (!badgeEl) return;
    badgeEl.classList.add("is-running");
    badgeEl.classList.remove("is-finished");

    const labelEl = badgeEl.querySelector(".search-label");
    if (labelEl) {
        if (name === "run_task" || name === "run_command") {
            labelEl.textContent = "Running command";
        } else if (name === "write_file") {
            const isArtifact = (args?.path || "").startsWith("$ARTIFACTS/") || (args?.path || "").startsWith("${ARTIFACTS}/");
            labelEl.textContent = isArtifact ? "Writing artifact" : "Writing file";
        } else if (["replace_file_content", "multi_replace_file_content", "search_and_replace", "edit_file", "replace_in_file", "str_replace"].includes(name)) {
            labelEl.textContent = "Editing file";
        } else if (name === "read_file") {
            labelEl.textContent = "Reading file";
        } else if (name === "web_search" || name === "fetch_web_content" || name === "web_fetch") {
            const isFetch = String(args?.type || "").toLowerCase() === "fetch" || /^https?:\/\//i.test(args?.query || "");
            labelEl.textContent = isFetch ? "Fetching" : "Searching";
        } else if (name === "list_dir") {
            labelEl.textContent = "Listing directory";
        }
    }

    const isCommand = (name === "run_task" || name === "run_command" || Boolean(args && (args.command || args.CommandLine || args.cmd)));
    if (isCommand && badgeEl._collapseDiv) {
        const cmdStr = args?.command || args?.CommandLine || args?.cmd || args?.script || args?.code;
        if (cmdStr) {
            const cmdText = badgeEl._collapseDiv.querySelector(".command-cmd-text");
            const cmdBox = badgeEl._collapseDiv.querySelector(".command-output-cmd");
            if (cmdText && cmdStr) {
                const cmdLines = String(cmdStr).split("\n");
                const isMulti = cmdLines.length > 3;
                const compact = isMulti ? cmdLines.slice(0, 3).join("\n") + "\n…" : cmdStr;
                cmdText.textContent = compact;
                if (cmdBox) {
                    cmdBox.dataset.full = cmdStr;
                    cmdBox.dataset.compact = compact;
                }
                badgeEl._displayCmd = cmdStr;
            }
        }
        const resEl = badgeEl._collapseDiv.querySelector(".command-output-res");
        if (resEl) {
            resEl.innerHTML = `<span class="terminal-stream-running">Running command…</span> <span class="terminal-stream-cursor">█</span>`;
        }
    }

    if (name === "run_task") {
        const cooldown = Math.max(1, parseInt(args.timer || args.timeout, 10) || 5);
        const ringBar = badgeEl.querySelector(".timer-ring-bar");
        if (ringBar) {
            ringBar.style.transition = "none";
            ringBar.style.strokeDashoffset = "108.39";
            void ringBar.getBoundingClientRect();
            ringBar.style.transition = `stroke-dashoffset ${cooldown}s linear`;
            ringBar.style.strokeDashoffset = "0";
        }
    }

    if (name === "schedule") {
        const cooldown = Math.max(0.1, parseFloat(args.DurationSeconds ?? args.duration_seconds ?? args.time ?? args.sleep_time ?? args.seconds ?? 5) || 5);
        const ringBar = badgeEl.querySelector(".timer-ring-bar");
        if (ringBar) {
            ringBar.style.transition = "none";
            ringBar.style.strokeDashoffset = "108.39";
            void ringBar.getBoundingClientRect();
            ringBar.style.transition = `stroke-dashoffset ${cooldown}s linear`;
            ringBar.style.strokeDashoffset = "0";
        }
    }
}

function extractStatText(html, type) {
    if (!html) return "";
    const match = html.match(new RegExp(`<span[^>]*class=["'][^"']*\\b${type}\\b[^"']*["'][^>]*>([^<]+)</span>`, "i"));
    return match ? match[1].trim() : "";
}

function updateTickerPill(pillEl, newText) {
    pillEl.dataset.count = newText;
    let tickerBox = pillEl.querySelector(".diff-ticker-box");
    if (!tickerBox) {
        tickerBox = document.createElement("span");
        tickerBox.className = "diff-ticker-box";
        const initialItem = document.createElement("span");
        initialItem.className = "diff-ticker-item";
        initialItem.textContent = newText;
        tickerBox.appendChild(initialItem);
        pillEl.innerHTML = "";
        pillEl.appendChild(tickerBox);
        return;
    }

    const items = tickerBox.querySelectorAll(".diff-ticker-item");
    const itemList = Array.from(items || []);
    const currentItem = itemList.find(el => !el.classList.contains("diff-ticker-exit")) || itemList[itemList.length - 1];
    const prevText = currentItem ? (currentItem.textContent || "").trim() : (pillEl.dataset.count || "").trim();
    if (prevText === newText) return;

    // Immediately remove any prior exit animations
    const priorExits = tickerBox.querySelectorAll(".diff-ticker-exit");
    (Array.from(priorExits || [])).forEach(el => el.remove());

    if (currentItem) {
        currentItem.classList.add("diff-ticker-exit");
        setTimeout(() => {
            if (currentItem.parentNode) currentItem.remove();
        }, 260);
    }

    const nextItem = document.createElement("span");
    nextItem.className = "diff-ticker-item diff-ticker-enter";
    nextItem.textContent = newText;
    tickerBox.appendChild(nextItem);
}

/**
 * Sets or updates the diff stats pill (+N / -N) on a tool badge with synchronized scroll-up fade animation.
 */
export function setBadgeDiffStats(badgeEl, queryEl, statHtml) {
    if (!badgeEl || !queryEl) return;
    let statsEl = badgeEl.querySelector(".badge-diff-stats");
    if (!statsEl) {
        if (!statHtml) return;
        statsEl = document.createElement("span");
        statsEl.className = "badge-diff-stats";
        const countEl = badgeEl.querySelector(".badge-edit-count");
        if (countEl) {
            countEl.insertAdjacentElement("afterend", statsEl);
        } else {
            queryEl.insertAdjacentElement("afterend", statsEl);
        }
    }

    if (!statHtml) {
        if (statsEl.parentNode) statsEl.remove();
        return;
    }

    const addText = extractStatText(statHtml, "add");
    const delText = extractStatText(statHtml, "del");

    // 1. Synchronized Additions Pill (+N)
    let addPill = statsEl.querySelector(".badge-diff-stat.add");
    if (addText) {
        if (!addPill) {
            addPill = document.createElement("span");
            addPill.className = "badge-diff-stat add";
            statsEl.appendChild(addPill);
        }
        updateTickerPill(addPill, addText);
    } else if (addPill) {
        addPill.remove();
    }

    // 2. Synchronized Deletions Pill (-N)
    let delPill = statsEl.querySelector(".badge-diff-stat.del");
    if (delText) {
        if (!delPill) {
            delPill = document.createElement("span");
            delPill.className = "badge-diff-stat del";
            statsEl.appendChild(delPill);
        }
        updateTickerPill(delPill, delText);
    } else if (delPill) {
        delPill.remove();
    }
}

/**
 * Updates badge indicators and collapse panel output upon completion.
 */
export function onToolComplete(name, args, badgeEl, data, options = {}) {
    if (!badgeEl) return;
    badgeEl.classList.remove("is-running");
    badgeEl.classList.add("is-finished");

    const labelEl = badgeEl.querySelector(".search-label");
    if (labelEl) {
        if (name === "run_task" || name === "run_command") {
            const isRunning = data && (data.running === true || data.status === "running" || data.status === "in_progress");
            labelEl.textContent = isRunning ? "Running in background" : "Ran command";
        } else if (name === "write_file") {
            const isArtifact = (args?.path || "").startsWith("$ARTIFACTS/") || (args?.path || "").startsWith("${ARTIFACTS}/");
            labelEl.textContent = isArtifact ? "Wrote artifact" : "Wrote file";
        } else if (["replace_file_content", "multi_replace_file_content", "search_and_replace", "edit_file", "replace_in_file", "str_replace"].includes(name)) {
            labelEl.textContent = "Edited file";
        } else if (name === "read_file") {
            labelEl.textContent = "Read file";
        } else if (name === "web_search" || name === "fetch_web_content" || name === "web_fetch") {
            const isFetch = String(args?.type || "").toLowerCase() === "fetch" || /^https?:\/\//i.test(args?.query || "");
            labelEl.textContent = isFetch ? "Fetched" : "Searched for";
        } else if (name === "list_dir") {
            labelEl.textContent = "Listed directory";
        }
    }

    if (name === "run_task" || name === "schedule") {
        const ringBar = badgeEl.querySelector(".timer-ring-bar");
        if (ringBar) {
            ringBar.style.transition = "stroke-dashoffset 0.15s ease, stroke 0.3s ease";
            ringBar.style.strokeDashoffset = "0";
        }
        badgeEl.classList.add("timer-finished");

        if (name === "schedule" && data) {
            const labelEl = badgeEl.querySelector(".search-label");
            const queryEl = badgeEl.querySelector(".search-query");
            if (data.status === "scheduled_detached" || data.detached) {
                if (labelEl) labelEl.textContent = "Detached to background";
                const taskDesc = (data.task_id || args.task) ? ` for ${data.task_id || args.task}` : "";
                const elapsed = data.DurationSeconds ?? data.time ?? args.DurationSeconds ?? args.duration_seconds ?? args.time ?? args.seconds ?? 60;
                if (queryEl) queryEl.textContent = `${elapsed}s supervisor watch${taskDesc}`;
            } else if (data.status === "scheduled_timer") {
                if (labelEl) labelEl.textContent = "Scheduled timer";
                const taskDesc = (data.task_id || args.task) ? ` for ${data.task_id || args.task}` : "";
                const dur = data.DurationSeconds ?? args.DurationSeconds ?? args.duration_seconds ?? args.time ?? args.seconds ?? 5;
                if (queryEl) queryEl.textContent = `${dur}s timer scheduled${taskDesc}`;
            } else if (data.status === "scheduled_cron") {
                if (labelEl) labelEl.textContent = "Scheduled cron";
                if (queryEl) queryEl.textContent = data.CronExpression || args.CronExpression || "recurring schedule";
            } else if (data.status === "task_completed") {
                if (labelEl) labelEl.textContent = "Task completed";
                if (queryEl) queryEl.textContent = `${data.task_id || args.task || "task"} exited in ${data.elapsed_seconds}s (code: ${data.exit_code ?? 0})`;
            } else if (data.status === "task_output") {
                if (labelEl) labelEl.textContent = "Task output";
                if (queryEl) queryEl.textContent = `${data.task_id || args.task || "task"} emitted output in ${data.elapsed_seconds}s`;
            } else {
                if (labelEl) labelEl.textContent = name === "schedule" ? "Scheduled timer" : "Timer hit";
                const taskDesc = args.task ? ` for ${args.task}` : "";
                const elapsed = data.elapsed_seconds ?? data.DurationSeconds ?? args.DurationSeconds ?? args.duration_seconds ?? args.time ?? args.seconds ?? 5;
                if (queryEl) queryEl.textContent = `${elapsed}s cooldown completed${taskDesc}`;
            }
        } else if ((name === "run_task" || name === "run_command") && data) {
            const isRunning = data.running === true || data.status === "running" || data.status === "in_progress";
            if (isRunning) {
                const labelEl = badgeEl.querySelector(".search-label");
                const queryEl = badgeEl.querySelector(".search-query");
                if (labelEl) labelEl.textContent = "Running in background";
                if (queryEl) {
                    const desc = args.task_name || deriveCommandTag(args.command) || data.task_id || "task";
                    queryEl.textContent = `${desc}${data.task_id ? ` (id: ${data.task_id})` : ""}`;
                }
            }
        }
    }

    if ((name === "ask_question" || name === "ask_questions") && data) {
        const labelEl = badgeEl.querySelector(".search-label");
        const queryEl = badgeEl.querySelector(".search-query");
        if (labelEl) labelEl.textContent = "Asked question";

            if (queryEl && (!queryEl.textContent || queryEl.textContent.trim() === "")) {
                const qList = Array.isArray(args.questions) ? args.questions : (args.question ? [args] : []);
                const firstQ = qList[0]?.question || args.question || "clarifying question";
                queryEl.textContent = qList.length > 1 ? `${firstQ} (+${qList.length - 1} more)` : firstQ;
            }

            let answerRowEl = badgeEl.querySelector(".badge-answer-subrow");
            if (!answerRowEl) {
                answerRowEl = document.createElement("div");
                answerRowEl.className = "badge-answer-subrow";
                const textContainer = labelEl ? (labelEl.parentElement || labelEl.parentNode) : badgeEl;
                if (textContainer) {
                    textContainer.appendChild(answerRowEl);
                } else {
                    badgeEl.appendChild(answerRowEl);
                }
            }
            badgeEl.classList.add("has-multiline");

            let answers = Array.isArray(data.answers) ? data.answers : null;
            let status = data.status;

            // Fallback for rehydrated messages stored as plain string formatted by formatToolResult
            if (!answers && typeof data.stdout === "string" && data.stdout.includes("Answered by user:")) {
                status = "answered";
                const matches = [...data.stdout.matchAll(/→\s*(.+)/g)];
                answers = matches.map(m => ({ answer: m[1].trim() }));
            } else if (!status && typeof data.stdout === "string" && data.stdout.includes("skipped")) {
                status = "skipped";
            }

            if (status === "answered" && Array.isArray(answers) && answers.length > 0) {
                answerRowEl.classList.remove("is-skipped");
                const ansText = answers.map(a => {
                    let ans = Array.isArray(a.answer) ? a.answer.join(", ") : (a.answer || "");
                    if (ans && !/^option\s+\d+/i.test(ans) && !/^\d+[\.\)]\s*/.test(ans)) {
                        const qObj = (args.questions || []).find(q => q.question === a.question) || (args.question === a.question ? args : null);
                        if (qObj && Array.isArray(qObj.options)) {
                            const optIdx = qObj.options.indexOf(ans);
                            if (optIdx >= 0) {
                                ans = `Option ${optIdx + 1}: ${ans}`;
                            }
                        }
                    }
                    return ans;
                }).filter(Boolean).join(" • ");

                answerRowEl.innerHTML = `
                    <span class="badge-answer-arrow" aria-hidden="true">&gt;</span>
                    <span class="badge-answer-status">Answered</span>
                    <span class="badge-answer-val">( ${escapeHTML(ansText || "Submitted")} )</span>
                `;
            } else if (status === "skipped" || status === "cancelled") {
                answerRowEl.classList.add("is-skipped");
                answerRowEl.innerHTML = `
                    <span class="badge-answer-arrow" aria-hidden="true">&gt;</span>
                    <span class="badge-answer-status">Skipped</span>
                `;
            }
        }

    if ((name === "replace_file_content" || name === "multi_replace_file_content" || name === "search_and_replace") && data) {
        const queryEl = badgeEl.querySelector(".search-query");
        if (queryEl) {
            const pathStr = data.path || args.path || args.TargetFile || args.file_path || "file";
            queryEl.textContent = pathStr;
            let adds = data.lines_added;
            let dels = data.lines_removed;
            if ((adds === undefined || dels === undefined) && data.diff) {
                const lines = data.diff.split("\n");
                let a = 0;
                let d = 0;
                for (const line of lines) {
                    if (line.startsWith("+") && !line.startsWith("+++")) a++;
                    else if (line.startsWith("-") && !line.startsWith("---")) d++;
                }
                adds = a;
                dels = d;
            }
            if (adds === undefined || dels === undefined) {
                if (args.target_content !== undefined || args.replacement_content !== undefined) {
                    dels = args.target_content ? String(args.target_content).split("\n").length : 0;
                    adds = args.replacement_content ? String(args.replacement_content).split("\n").length : 0;
                } else if (Array.isArray(args.replacement_chunks)) {
                    let totalA = 0;
                    let totalD = 0;
                    for (const c of args.replacement_chunks) {
                        const t = c.target_content || c.TargetContent || "";
                        const r = c.replacement_content || c.ReplacementContent || "";
                        if (t) totalD += String(t).split("\n").length;
                        if (r) totalA += String(r).split("\n").length;
                    }
                    adds = totalA;
                    dels = totalD;
                }
            }

            adds = adds || 0;
            dels = dels || 0;

            // Track continuous cumulative statistics
            badgeEl._totalAdded = (badgeEl._totalAdded || 0) + adds;
            badgeEl._totalRemoved = (badgeEl._totalRemoved || 0) + dels;
            badgeEl._editSteps = badgeEl._editSteps || [];

            // Compute description for this edit step
            const stepNum = badgeEl._editSteps.length + 1;
            let stepDesc = args.description || args.Description || args.instruction || args.Instruction || "";
            if (!stepDesc) {
                if (args.start_line !== undefined || args.StartLine !== undefined) {
                    const start = args.start_line ?? args.StartLine;
                    const end = args.end_line ?? args.EndLine ?? start;
                    stepDesc = `Lines ${start}-${end}`;
                } else {
                    stepDesc = `Edit #${stepNum}`;
                }
            }

            let diffStr = data.diff;
            if (!diffStr) {
                if (args.target_content !== undefined && args.replacement_content !== undefined) {
                    const targetLines = String(args.target_content).split("\n");
                    const replLines = String(args.replacement_content).split("\n");
                    diffStr = `--- a/${pathStr}\n+++ b/${pathStr}\n@@ -1,${targetLines.length} +1,${replLines.length} @@\n` +
                        targetLines.map(l => `-${l}`).join("\n") + "\n" +
                        replLines.map(l => `+${l}`).join("\n");
                }
            }

            badgeEl._editSteps.push({
                step: stepNum,
                toolName: name,
                desc: stepDesc,
                adds,
                dels,
                diff: diffStr
            });

            // Update edit count pill
            let countEl = badgeEl.querySelector(".badge-edit-count");
            if (!countEl) {
                countEl = document.createElement("span");
                countEl.className = "badge-edit-count";
                queryEl.insertAdjacentElement("afterend", countEl);
            }
            const count = Math.max(badgeEl._editCount || 1, badgeEl._editSteps.length);
            countEl.textContent = count === 1 ? `(1 edit)` : `(${count} edits)`;
            countEl.classList.remove("count-updated");
            void countEl.offsetWidth;
            countEl.classList.add("count-updated");

            // Update cumulative diff stats pill
            let statHtml = "";
            if (badgeEl._totalAdded > 0) {
                statHtml += `<span class="badge-diff-stat add">+${badgeEl._totalAdded}</span>`;
            }
            if (badgeEl._totalRemoved > 0) {
                statHtml += `<span class="badge-diff-stat del">-${badgeEl._totalRemoved}</span>`;
            }
            setBadgeDiffStats(badgeEl, queryEl, statHtml);
        }
    }

    if (name === "write_file" && data) {
        const queryEl = badgeEl.querySelector(".search-query");
        if (queryEl) {
            const pathStr = data.path || args.path || args.TargetFile || "file";
            queryEl.textContent = pathStr;
            const lineCount = data.line_count || (args.content || args.CodeContent ? String(args.content || args.CodeContent).split("\n").length : 0);
            if (lineCount > 0) {
                setBadgeDiffStats(badgeEl, queryEl, `<span class="badge-diff-stat add">+${lineCount}</span>`);
            } else {
                setBadgeDiffStats(badgeEl, queryEl, "");
            }
        }
    }

    if (name === "grep_search" && data) {
        const queryEl = badgeEl.querySelector(".search-query");
        if (queryEl) {
            const count = data.total_matches !== undefined ? `${data.total_matches} match${data.total_matches === 1 ? '' : 'es'}` : (data.total_files !== undefined ? `${data.total_files} file${data.total_files === 1 ? '' : 's'}` : "");
            const queryTerm = args.Query !== undefined ? args.Query : (args.query || args.pattern || "");
            if (count) {
                queryEl.textContent = `"${queryTerm}" (${count})`;
            }
        }
    }

    if (name === "list_dir" && data) {
        const queryEl = badgeEl.querySelector(".search-query");
        if (queryEl) {
            const countStr = `${data.subdirectories ?? 0} dir(s), ${data.files ?? 0} file(s)`;
            const dirPath = args.DirectoryPath || args.path || args.dir_path || args.dirPath || ".";
            queryEl.textContent = `${dirPath} (${countStr})`;
        }
    }

    if (name === "write_todos" && data) {
        const labelEl = badgeEl.querySelector(".search-label");
        const queryEl = badgeEl.querySelector(".search-query");
        if (labelEl) labelEl.textContent = "Task plan";
        if (queryEl) {
            const inProg = (data.todos || []).find(t => t.status === "in_progress");
            const inProgText = inProg ? ` • In progress: ${inProg.content}` : (data.completed === data.total ? " • All completed" : "");
            queryEl.textContent = `${data.completed}/${data.total} completed${inProgText}`;
        }
    }

    // Format output in collapse div if present
    if (badgeEl._collapseDiv && data) {
        const resEl = badgeEl._collapseDiv.querySelector(".command-output-res");
        if (resEl) {
            if ((name === "ask_question" || name === "ask_questions") && data) {
                let answers = Array.isArray(data.answers) ? data.answers : null;
                if (!answers && typeof data.stdout === "string" && data.stdout.includes("Answered by user:")) {
                    const matches = [...data.stdout.matchAll(/•\s*(.+)\n\s*→\s*(.+)/g)];
                    answers = matches.map(m => ({ question: m[1].trim(), answer: m[2].trim() }));
                }
                const isSkipped = data.status === "skipped" || (typeof data.stdout === "string" && data.stdout.includes("skipped"));
                let html = `<div class="question-output-card" style="padding: 10px 14px; font-size: 13px;">`;
                if (isSkipped) {
                    html += `<div style="color: var(--text-tertiary); font-style: italic;">Questionnaire was skipped by the user.</div>`;
                } else if (Array.isArray(answers) && answers.length > 0) {
                    html += `<div style="font-weight: 600; margin-bottom: 6px; color: var(--text-primary);">User Response${answers.length > 1 ? "s" : ""}:</div>`;
                    html += `<ul style="margin: 0; padding-left: 18px; color: var(--text-secondary);">`;
                    answers.forEach(a => {
                        const ansStr = Array.isArray(a.answer) ? a.answer.join(", ") : a.answer;
                        html += `<li style="margin-bottom: 4px;"><strong>${escapeHTML(a.question || "Question")}:</strong> <span style="color: var(--accent-primary, #6366f1); font-weight: 500;">${escapeHTML(ansStr)}</span></li>`;
                    });
                    html += `</ul>`;
                }
                html += `</div>`;
                resEl.innerHTML = html;
                return;
            }

            const collapseInner = badgeEl._collapseDiv.querySelector(".badge-collapse-inner") || badgeEl._collapseDiv;

            if ((name === "replace_file_content" || name === "multi_replace_file_content" || name === "search_and_replace") && (data.diff || (args.target_content && args.replacement_content) || args.replacement_chunks || (badgeEl._editSteps && badgeEl._editSteps.length > 0))) {
                const filePath = data.path || args.TargetFile || args.path || args.file_path || "";
                const steps = badgeEl._editSteps || [];
                const totalAdds = badgeEl._totalAdded !== undefined ? badgeEl._totalAdded : (data.lines_added || 0);
                const totalDels = badgeEl._totalRemoved !== undefined ? badgeEl._totalRemoved : (data.lines_removed || 0);

                let combinedDiffStr = "";
                if (steps.length > 0) {
                    combinedDiffStr = steps.map(s => s.diff).filter(Boolean).join("\n");
                }
                if (!combinedDiffStr) {
                    if (data.diff) {
                        combinedDiffStr = data.diff;
                    } else if (args.target_content !== undefined && args.replacement_content !== undefined) {
                        const targetLines = String(args.target_content).split("\n");
                        const replLines = String(args.replacement_content).split("\n");
                        combinedDiffStr = `--- a/${filePath || "file"}\n+++ b/${filePath || "file"}\n@@ -1,${targetLines.length} +1,${replLines.length} @@\n` +
                            targetLines.map(l => `-${l}`).join("\n") + "\n" +
                            replLines.map(l => `+${l}`).join("\n");
                    }
                }

                if (combinedDiffStr || steps.length > 0) {
                    let summaryHtml = "";
                    if (steps.length > 1) {
                        summaryHtml = `
                        <div class="file-edit-steps-summary">
                            <div class="file-edit-steps-header">
                                <span>Modified across ${steps.length} edits</span>
                                <span class="file-edit-step-stats">
                                    ${totalAdds > 0 ? `<span class="badge-diff-stat add">+${totalAdds}</span>` : ""}
                                    ${totalDels > 0 ? `<span class="badge-diff-stat del">-${totalDels}</span>` : ""}
                                </span>
                            </div>
                            <div class="file-edit-steps-timeline">
                                ${steps.map(s => `
                                    <div class="file-edit-step-item">
                                        <div class="file-edit-step-left">
                                            <span class="file-edit-step-num">#${s.step}</span>
                                            <span class="file-edit-step-desc">${escapeHTML(s.desc || s.toolName)}</span>
                                        </div>
                                        <div class="file-edit-step-stats">
                                            ${s.adds > 0 ? `<span class="badge-diff-stat add">+${s.adds}</span>` : ""}
                                            ${s.dels > 0 ? `<span class="badge-diff-stat del">-${s.dels}</span>` : ""}
                                        </div>
                                    </div>
                                `).join("")}
                            </div>
                        </div>`;
                    }

                    const diffCardHtml = combinedDiffStr ? renderDiffCardHtml({
                        diffStr: combinedDiffStr,
                        filePath,
                        stats: {
                            additions: totalAdds,
                            deletions: totalDels
                        }
                    }) : "";

                    collapseInner.innerHTML = summaryHtml + diffCardHtml;
                    bindDiffViewerCards(collapseInner);
                    renderIcons(collapseInner);
                    return;
                }
            }

            if (name === "read_file" && !(data.type === "image" || (typeof data.mime === "string" && data.mime.startsWith("image/"))) && data.content !== undefined) {
                const filePath = data.path || args.AbsolutePath || args.path || args.file_path || "";
                const startLine = args.StartLine || 1;
                collapseInner.innerHTML = renderCodeViewerCardHtml({
                    code: data.content,
                    filePath,
                    startLine
                });
                bindDiffViewerCards(collapseInner);
                renderIcons(collapseInner);
                return;
            }

            if (name === "write_file" && (args.content || args.CodeContent || data.content)) {
                const filePath = data.path || args.TargetFile || args.path || args.file_path || "";
                const content = args.content || args.CodeContent || data.content || "";
                if (data.is_overwrite && data.diff) {
                    collapseInner.innerHTML = renderDiffCardHtml({
                        diffStr: data.diff,
                        filePath,
                        stats: {
                            additions: data.lines_added,
                            deletions: data.lines_removed
                        }
                    });
                } else {
                    collapseInner.innerHTML = renderCodeViewerCardHtml({
                        code: content,
                        filePath,
                        startLine: 1
                    });
                }
                bindDiffViewerCards(collapseInner);
                renderIcons(collapseInner);
                return;
            }

            let outText = "";
            const isRunning = data.running === true || data.status === "running" || data.status === "in_progress";
            const isLarge = data.is_large_output || (data.stdout && data.stdout.split("\n").length > 150);
            if (name === "run_task" || name === "run_command") {
                const rawOutput = data.truncated_lines || data.stdout || "";
                outText = `id: ${data.task_id || args.task_id || args.task_name || "task"}\n`;
                if (isRunning) {
                    outText += `status: running\n`;
                } else if (data.status) {
                    outText += `status: ${data.status}\n`;
                }
                if (!isRunning && data.exit_code !== undefined && data.exit_code !== null) {
                    outText += `exit_code: ${data.exit_code}\n`;
                }
                outText += `ran_for: ${data.ran_for || data.elapsed_seconds || "1.0"}s\n`;
                if (data.started_at) {
                    outText += `started_at: ${data.started_at}\n`;
                }
                if (!isRunning && data.ended_at) {
                    outText += `ended_at: ${data.ended_at}\n`;
                }
                if (data.scratch_log_path) {
                    outText += `sys: ${isLarge ? "output has been saved to" : "log saved to"} ${data.scratch_log_path}\n`;
                } else if (isLarge) {
                    outText += `sys: output has been saved to $SCRATCH/${args.task_name ? (args.task_name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') + '-') : ''}${data.task_id || 'task'}.log\n`;
                }
                if (isLarge) {
                    const lines = rawOutput.split("\n").slice(-150);
                    const indentedLines = lines.map(l => "      " + l).join("\n");
                    if (data.stderr && data.stderr.trim()) {
                        outText += `stderr: [output truncated ... showing last 150 lines]\n${indentedLines}\n`;
                    } else {
                        outText += `stdout: [output truncated ... showing last 150 lines]\n${indentedLines}\n`;
                    }
                } else {
                    if (data.stdout && data.stdout.trim()) {
                        outText += `stdout:\n${data.stdout.split("\n").map(l => "      " + l).join("\n")}\n`;
                    }
                    if (data.stderr && data.stderr.trim()) {
                        outText += `stderr:\n${data.stderr.split("\n").map(l => "      " + l).join("\n")}\n`;
                    }
                }
            } else if (name === "read_file") {
                if (data.type === "image" || (typeof data.mime === "string" && data.mime.startsWith("image/"))) {
                    const labelEl = badgeEl.querySelector(".search-label");
                    if (labelEl) labelEl.textContent = "Viewed Image";
                    const iconCircle = badgeEl.querySelector(".search-icon-circle");
                    if (iconCircle) {
                        iconCircle.innerHTML = '<i data-lucide="image" aria-hidden="true"></i>';
                        renderIcons(iconCircle);
                    }
                    outText = `[Image: ${data.path} (${data.mime || "image"}, ${data.human_size || ""})]\n${data.markdown || ""}`;
                    if (data.data_url && badgeEl._collapseDiv) {
                        let imgPreview = badgeEl._collapseDiv.querySelector(".tool-image-preview");
                        if (!imgPreview) {
                            imgPreview = document.createElement("img");
                            imgPreview.className = "tool-image-preview";
                            imgPreview.style.maxWidth = "100%";
                            imgPreview.style.maxHeight = "320px";
                            imgPreview.style.borderRadius = "8px";
                            imgPreview.style.marginTop = "10px";
                            imgPreview.style.display = "block";
                            imgPreview.style.objectFit = "contain";
                            imgPreview.style.boxShadow = "0 4px 12px rgba(0,0,0,0.15)";
                            badgeEl._collapseDiv.appendChild(imgPreview);
                        }
                        imgPreview.src = data.data_url;
                    }
                } else if (data.content !== undefined) {
                    outText = data.content || "(Empty file)";
                } else if (data.message || data.note || data.status || data.error) {
                    outText = data.message || data.note || data.error || data.status;
                } else {
                    outText = JSON.stringify(data, null, 2);
                }
            } else if (name === "list_dir") {
                outText = data.output || (data.entries ? JSON.stringify(data.entries, null, 2) : JSON.stringify(data, null, 2));
            } else if (name === "write_file") {
                outText = data.message || JSON.stringify(data, null, 2);
            } else if (name === "replace_file_content" || name === "multi_replace_file_content" || name === "search_and_replace") {
                const diffSection = data.diff ? `\n\n${data.diff}` : "";
                outText = (data.message || `Edited ${data.path || "file"}`) + diffSection;
            } else if (name === "grep_search") {
                const engine = data.engine || data.engine_used || "ripgrep";
                const trunc = data.is_truncated ? " (capped at 50 results)" : "";
                if (data.matches && Array.isArray(data.matches)) {
                    outText = `Found ${data.total_matches ?? data.matches.length} match(es) [${engine}]${trunc}:\n` +
                        data.matches.map(m => `${m.filename || m.file}:${m.line_number}: ${m.line_content}`).join("\n");
                } else if (data.files && Array.isArray(data.files)) {
                    outText = `Found ${data.total_files ?? data.files.length} file(s) [${engine}]${trunc}:\n` +
                        data.files.join("\n");
                } else {
                    outText = JSON.stringify(data, null, 2);
                }
            } else if (name === "generate_image" || name === "get_image_status") {
                if (data.background || data.status === "in_progress" || data.status === "running") {
                    outText = `[Image Generation In Progress (Task ID: ${data.task_id})]\n${data.prompt || data.message || "Generating in background..."}`;
                } else {
                    const imgData = data.result || data;
                    outText = `[Image Generated: ${imgData.model || "flux"} (${imgData.dimensions?.width || 1024}x${imgData.dimensions?.height || 1024})]\n${imgData.markdown || (imgData.url ? `![](${imgData.url})` : "")}\nDirect URL: ${imgData.url || ""}`;
                    if (imgData.url && badgeEl._collapseDiv) {
                        let imgPreview = badgeEl._collapseDiv.querySelector(".tool-image-preview");
                        if (!imgPreview) {
                            imgPreview = document.createElement("img");
                            imgPreview.className = "tool-image-preview";
                            imgPreview.style.maxWidth = "100%";
                            imgPreview.style.maxHeight = "320px";
                            imgPreview.style.borderRadius = "8px";
                            imgPreview.style.marginTop = "10px";
                            imgPreview.style.display = "block";
                            imgPreview.style.objectFit = "contain";
                            imgPreview.style.boxShadow = "0 4px 12px rgba(0,0,0,0.15)";
                            badgeEl._collapseDiv.appendChild(imgPreview);
                        }
                        imgPreview.src = imgData.url;
                    }
                }
            } else if (name === "manage_tasks") {
                if (isRunning) {
                    outText = `id: ${data.task_id || args.task_id || "task"}\nstatus: running\n`;
                    if (data.stdout && data.stdout.trim()) {
                        outText += `stdout:\n${data.stdout.trim()}\n`;
                    }
                    if (data.stderr && data.stderr.trim()) {
                        outText += `stderr:\n${data.stderr.trim()}\n`;
                    }
                    if (data.output && !data.stdout && !data.stderr) {
                        outText += `${data.output}\n`;
                    }
                } else if (data.status === "task_completed" || (typeof data.status === "string" && data.status.includes("terminated"))) {
                    outText = data.output || data.status || `Task ${args.task_id || args.id} terminated.`;
                } else if (data.output) {
                    outText = data.output;
                } else if (data.status) {
                    outText = `status: ${data.status}\n${data.stdout ? `stdout:\n${data.stdout}` : ""}${data.stderr ? `stderr:\n${data.stderr}` : ""}`.trim();
                } else {
                    outText = JSON.stringify(data, null, 2);
                }
            } else if (name === "schedule") {
                const dur = data.elapsed_seconds ?? data.DurationSeconds ?? args.DurationSeconds ?? args.duration_seconds ?? args.time ?? args.seconds ?? 0;
                outText = data.message || `[Schedule Result: ${data.status || "completed"}] Duration: ${dur}s${data.exit_code !== undefined ? ` (Exit code: ${data.exit_code})` : ""}`;
                if (data.reason) outText += `\nReason: ${data.reason}`;
                if (data.task_id || args.task) outText += `\nTask: ${data.task_id || args.task}`;
                if (data.end_response) outText += `\nEnd Response: ${data.end_response}`;
                if (data.stdout || data.stderr || data.output) {
                    outText += "\n\n" + (data.stdout || data.output || "") + (data.stderr ? ("\n" + data.stderr) : "");
                }
            } else if (name === "list_mcp" || name === "list_mcp_tools" || name === "mcp_list") {
                if (data.tools && Array.isArray(data.tools)) {
                    outText = `MCP Server: ${data.server} (${data.tool_count} tools)\n` +
                        data.tools.map(t => `• ${t.name}: ${t.description}`).join("\n");
                } else if (data.servers && Array.isArray(data.servers)) {
                    outText = `Connected MCP Servers (${data.server_count}):\n` +
                        data.servers.map(s => `• ${s.id} (${s.status}): ${s.tool_count} tools [${(s.tools || []).join(", ") || "none"}]`).join("\n");
                } else {
                    outText = JSON.stringify(data, null, 2);
                }
            } else if (name === "call_mcp" || name === "call_mcp_tool" || name === "mcp_call" || (typeof name === "string" && name.startsWith("mcp_"))) {
                if (typeof data === "string") {
                    outText = data;
                } else if (data.content && Array.isArray(data.content)) {
                    outText = data.content.map(c => c.text || JSON.stringify(c)).join("\n");
                } else if (data.result !== undefined) {
                    outText = typeof data.result === "string" ? data.result : JSON.stringify(data.result, null, 2);
                } else {
                    outText = JSON.stringify(data, null, 2);
                }
            } else if (data.stdout || data.stderr) {
                outText = (data.stdout || "") + (data.stderr ? ("\n" + data.stderr) : "");
            } else if (name === "web_search") {
                const parts = [];
                if (data.excerpts && Array.isArray(data.excerpts) && data.excerpts.length > 0) {
                    parts.push("=== DEEPSEARCH RAG EXCERPTS (PAS-BM25) ===");
                    for (const ex of data.excerpts) {
                        parts.push(`[${ex.source}] (${ex.url})\n${ex.text}`);
                    }
                    parts.push("=== SEARCH RESULTS ===");
                }
                if (data.results && Array.isArray(data.results)) {
                    parts.push(data.results.map(r => `[${r.title || r.url}]\n${r.url ? r.url + "\n" : ""}${(r.snippet || r.text || r.content || "").slice(0, 800)}${(r.snippet || r.text || r.content || "").length > 800 ? "..." : ""}`).join("\n\n---\n\n"));
                } else if (data.markdown || data.content) {
                    parts.push(data.markdown || data.content);
                } else if (parts.length === 0) {
                    parts.push(JSON.stringify(data, null, 2));
                }
                outText = parts.join("\n\n");
            } else if (data.results && Array.isArray(data.results)) {
                outText = data.results.map(r => `[${r.title || r.url}]\n${(r.text || "").slice(0, 800)}${r.text?.length > 800 ? "..." : ""}`).join("\n\n---\n\n");
            } else {
                outText = JSON.stringify(data, null, 2);
            }
            const isCommand = (name === "run_task" || name === "run_command" || Boolean(args && (args.command || args.CommandLine || args.cmd)));
            if (isCommand) {
                if (data && data.alreadyStreamed) {
                    // Already streamed live in real-time as the command ran
                    const cursor = resEl.querySelector(".terminal-stream-cursor");
                    if (cursor) cursor.remove();
                    if (!resEl.textContent.trim()) {
                        const rawStreamed = (data.clean_stdout || data.stdout || "") +
                            ((data.clean_stderr || data.stderr) ? "\n" + (data.clean_stderr || data.stderr) : "");
                        resEl.innerHTML = parseTerminalAnsi(rawStreamed.trim() || "(Executed with no standard output)");
                    }
                } else if (!options.isRehydration) {
                    streamTerminalOutput(resEl, outText);
                } else {
                    resEl.innerHTML = parseTerminalAnsi(outText.trim() || "(Executed with no standard output)");
                }
            } else {
                resEl.textContent = outText.trim() || "(Executed with no standard output)";
            }
        }
    }
}

/**
 * Marks badge as finished/failed on error.
 */
export function onToolError(name, badgeEl, error = null) {
    if (!badgeEl) return;
    // Always mark as visually complete so the badge never stays in a "Running..." state
    badgeEl.classList.add("timer-finished");
    if (badgeEl._collapseDiv) {
        const resEl = badgeEl._collapseDiv.querySelector(".command-output-res");
        if (resEl) {
            const errStr = error && error.message ? error.message : (error ? String(error) : "Execution failed");
            resEl.textContent = `Error: ${errStr}`;
            resEl.style.color = "#f87171";
        }
    }
}
