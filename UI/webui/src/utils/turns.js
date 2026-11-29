/* =========================================================
   CONVERSATION TURN HELPERS
   Some turns are stored with the "user" role but are not rendered as a
   regular user bubble (legacy system notices, wake-up notifications,
   inter-agent messages). The renderer, the compactor and the history
   mutators must agree on which turns those are, so the prefixes and the
   predicate live here instead of being re-implemented at each call site.
   ========================================================= */

const SYSTEM_NOTICE_PREFIX = "[System Notice]:";

const NON_BUBBLE_PREFIXES = [
    SYSTEM_NOTICE_PREFIX,
    "[Background Task Notification]:",
    "[Timer Notification]:",
    "[Background Task Timeout]:",
    "[Agent Message]:",
    "[Message from Agent"
];

/**
 * Text of a stored message content (plain string or multimodal parts array).
 */
export function getUserTurnText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .filter(part => part && part.type === "text")
            .map(part => part.text || "")
            .join(" ");
    }
    return "";
}

/**
 * Legacy synthetic notice: a user-role message that only ever existed to steer
 * the model and is dropped from requests and rendering.
 */
export function isSystemNotice(m) {
    return Boolean(m && m.role === "user" && getUserTurnText(m.content).startsWith(SYSTEM_NOTICE_PREFIX));
}

/**
 * True when a stored user turn is rendered as a real .message.user bubble.
 * Only these turns may be counted when mapping a bubble back to its history entry.
 */
export function isRenderedUserTurn(m) {
    if (!m || m.role !== "user") return false;
    if (m.isNotification) return false;
    if (m.isAgentMessage === true || m.sender === "agent") return false;
    const text = getUserTurnText(m.content).trim();
    return !NON_BUBBLE_PREFIXES.some(prefix => text.startsWith(prefix));
}
