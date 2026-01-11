const chat = document.getElementById("chat");
const statusEl = document.getElementById("status");
const form = document.getElementById("form");
const input = document.getElementById("input");
const roundsEl = document.getElementById("rounds");
const maxWordsEl = document.getElementById("maxWords");
const maxHistoryCharsEl = document.getElementById("maxHistoryChars");
const resetBtn = document.getElementById("reset");
const appTitleEl = document.getElementById("app-title");
const labelRoundsEl = document.getElementById("label-rounds");
const labelMaxWordsEl = document.getElementById("label-max-words");
const labelMaxHistoryEl = document.getElementById("label-max-history");
const labelLanguageEl = document.getElementById("label-language");
const localeSelectEl = document.getElementById("locale");
const localeOptDeEl = document.getElementById("opt-de");
const localeOptEnEl = document.getElementById("opt-en");
const sendBtn = document.getElementById("send");
const hintEl = document.getElementById("hint");
const roundIndicatorEl = document.getElementById("round-indicator");
const turnCodexEl = document.getElementById("turn-codex");
const turnGeminiEl = document.getElementById("turn-gemini");

const TURN_ITEMS = {
    Codex: turnCodexEl,
    Gemini: turnGeminiEl
};

const I18N = {
    de: {
        pageTitle: "AI-Debater",
        appTitle: "AI-Debater",
        roundsLabel: "Runden (je Runde 2 Antworten)",
        maxWordsLabel: "Max Woerter",
        maxHistoryLabel: "History (Chars)",
        languageLabel: "Sprache",
        resetButton: "Reset",
        sendButton: "Senden",
        inputPlaceholder: "Schreibe deine Frage...",
        hint: "Hinweis: Beide CLIs muessen installiert und eingeloggt sein.",
        localeOption: { de: "Deutsch", en: "English" },
        state: { thinking: "denkt", writing: "schreibt", idle: "bereit" },
        typing: { thinking: "{{role}} tippt...", writing: "{{role}} tippt..." },
        section: { default: "Antwort" },
        badge: {
            round: "Runde {{round}}",
            phase: { open: "Eroeffnung", rebut: "Konter", final: "Final" }
        },
        roundIndicator: {
            round: "Runde {{round}} von {{total}}",
            phase: { open: "Eroeffnung", rebut: "Konter", final: "Finale Statements" },
            idle: ""
        },
        status: {
            connected: "Verbunden.",
            done: "Fertig.",
            busy: "Noch beschaeftigt - warte auf Abschluss der aktuellen Debatte.",
            error: "Fehler.",
            reset: "Chatverlauf zurueckgesetzt.",
            round: {
                open: "Runde {{round}}: {{actor}} eroeffnet...",
                rebut: "Runde {{round}}: {{actor}} kontert..."
            },
            final: "Finales Statement: {{actor}}..."
        },
        error: { generic: "Fehler.", unknown: "Unbekannter Fehler" }
    },
    en: {
        pageTitle: "AI-Debater",
        appTitle: "AI-Debater",
        roundsLabel: "Rounds (2 replies per round)",
        maxWordsLabel: "Max words",
        maxHistoryLabel: "History (chars)",
        languageLabel: "Language",
        resetButton: "Reset",
        sendButton: "Send",
        inputPlaceholder: "Type your question...",
        hint: "Note: Both CLIs must be installed and logged in.",
        localeOption: { de: "Deutsch", en: "English" },
        state: { thinking: "thinking", writing: "writing", idle: "idle" },
        typing: { thinking: "{{role}} is typing...", writing: "{{role}} is typing..." },
        section: { default: "Answer" },
        badge: {
            round: "Round {{round}}",
            phase: { open: "Opening", rebut: "Rebuttal", final: "Final" }
        },
        roundIndicator: {
            round: "Round {{round}} of {{total}}",
            phase: { open: "Opening", rebut: "Rebuttal", final: "Final statements" },
            idle: ""
        },
        status: {
            connected: "Connected.",
            done: "Done.",
            busy: "Still busy - waiting for the current debate to finish.",
            error: "Error.",
            reset: "Chat history reset.",
            round: {
                open: "Round {{round}}: {{actor}} opens...",
                rebut: "Round {{round}}: {{actor}} rebuts..."
            },
            final: "Final statement: {{actor}}..."
        },
        error: { generic: "Error.", unknown: "Unknown error" }
    }
};

const DEFAULT_LOCALE = "de";
const SUPPORTED_LOCALES = new Set(["de", "en"]);
let currentLocale = DEFAULT_LOCALE;
let lastStatus = null;
let activeRounds = null;
const streamMessages = new Map();
const typingIndicators = new Map();

function resolveInitialLocale() {
    const stored = localStorage.getItem("locale");
    if (stored && SUPPORTED_LOCALES.has(stored)) return stored;
    const nav = (navigator.language || "").toLowerCase();
    if (nav.startsWith("en")) return "en";
    if (nav.startsWith("de")) return "de";
    return DEFAULT_LOCALE;
}

function getI18nValue(locale, key) {
    const parts = key.split(".");
    let current = I18N[locale];
    for (const part of parts) {
        if (!current || typeof current !== "object" || !(part in current)) return undefined;
        current = current[part];
    }
    return current;
}

function interpolate(text, vars) {
    return String(text || "").replace(/\{\{(\w+)\}\}/g, (_, key) => {
        if (!vars || vars[key] === undefined || vars[key] === null) return "";
        return String(vars[key]);
    });
}

function t(key, vars) {
    const value = getI18nValue(currentLocale, key) ?? getI18nValue(DEFAULT_LOCALE, key) ?? key;
    if (typeof value === "string") return interpolate(value, vars);
    return value;
}

function getRoleClass(role) {
    if (role === "User") return "role-user";
    if (role === "Codex") return "role-codex";
    if (role === "Gemini") return "role-gemini";
    if (role === "ERROR") return "role-error";
    return "";
}

function getTypingLabel(role, state) {
    const key = state === "writing" ? "writing" : "thinking";
    const label = t(`typing.${key}`, { role });
    return label || `${role}...`;
}

function showTypingIndicator(role, state) {
    if (!role) return;
    const existing = typingIndicators.get(role);
    const labelText = getTypingLabel(role, state);
    if (existing) {
        if (existing.labelEl) existing.labelEl.textContent = labelText;
        return;
    }
    const div = document.createElement("div");
    div.className = `msg typing ${getRoleClass(role)}`;
    div.dataset.typingRole = role;

    const meta = document.createElement("div");
    meta.className = "meta";

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = role;

    const label = document.createElement("span");
    label.className = "typing-label";
    label.textContent = labelText;

    meta.appendChild(badge);
    meta.appendChild(label);

    const body = document.createElement("div");
    body.className = "body";
    const dots = document.createElement("span");
    dots.className = "typing-dots";
    for (let i = 0; i < 3; i++) {
        const dot = document.createElement("span");
        dots.appendChild(dot);
    }
    body.appendChild(dots);

    div.appendChild(meta);
    div.appendChild(body);
    chat.appendChild(div);
    chat.scrollTop = chat.scrollHeight;

    typingIndicators.set(role, { el: div, labelEl: label });
}

function removeTypingIndicator(role) {
    const existing = typingIndicators.get(role);
    if (!existing) return;
    existing.el.remove();
    typingIndicators.delete(role);
}

function clearTypingIndicators() {
    typingIndicators.forEach((entry) => {
        entry.el.remove();
    });
    typingIndicators.clear();
}

function applyLocale(locale) {
    if (!SUPPORTED_LOCALES.has(locale)) {
        locale = DEFAULT_LOCALE;
    }
    currentLocale = locale;
    document.documentElement.lang = locale;
    document.title = t("pageTitle");
    appTitleEl.textContent = t("appTitle");
    labelRoundsEl.textContent = t("roundsLabel");
    labelMaxWordsEl.textContent = t("maxWordsLabel");
    labelMaxHistoryEl.textContent = t("maxHistoryLabel");
    labelLanguageEl.textContent = t("languageLabel");
    resetBtn.textContent = t("resetButton");
    sendBtn.textContent = t("sendButton");
    input.placeholder = t("inputPlaceholder");
    hintEl.textContent = t("hint");
    if (localeOptDeEl) localeOptDeEl.textContent = t("localeOption.de");
    if (localeOptEnEl) localeOptEnEl.textContent = t("localeOption.en");
    if (localeSelectEl) localeSelectEl.value = locale;
    refreshTurnStates();
    if (lastStatus) {
        setStatus(formatStatus(lastStatus));
        setRoundIndicatorFromStatus(lastStatus);
    }
}

currentLocale = resolveInitialLocale();
applyLocale(currentLocale);

const ws = new WebSocket(`ws://${location.host}`);

function normalizeSectionName(text) {
    return String(text || "")
        .toLowerCase()
        .replace(/\u00e4/g, "ae")
        .replace(/\u00f6/g, "oe")
        .replace(/\u00fc/g, "ue")
        .replace(/\u00df/g, "ss")
        .replace(/\s+/g, " ")
        .trim();
}

const SECTION_NAMES = new Set([
    "kritik",
    "verbesserte antwort",
    "eroeffnungsstatement",
    "kernpunkte",
    "unsicherheit",
    "finales statement",
    "critique",
    "improved answer",
    "opening statement",
    "key points",
    "uncertainty",
    "final statement"
]);

function isSectionHeading(text) {
    return SECTION_NAMES.has(normalizeSectionName(text));
}

function appendFormattedText(parent, text) {
    const value = String(text || "");
    let idx = 0;
    while (idx < value.length) {
        const start = value.indexOf("**", idx);
        if (start === -1) {
            parent.appendChild(document.createTextNode(value.slice(idx)));
            break;
        }
        const end = value.indexOf("**", start + 2);
        if (end === -1) {
            parent.appendChild(document.createTextNode(value.slice(idx)));
            break;
        }
        if (start > idx) {
            parent.appendChild(document.createTextNode(value.slice(idx, start)));
        }
        const inner = value.slice(start + 2, end);
        if (inner.length === 0) {
            parent.appendChild(document.createTextNode("**"));
        } else {
            const strong = document.createElement("strong");
            strong.textContent = inner;
            parent.appendChild(strong);
        }
        idx = end + 2;
    }
}

function buildPreformattedContent(content) {
    const pre = document.createElement("pre");
    const lines = String(content || "").split(/\r?\n/);
    lines.forEach((line, index) => {
        appendFormattedText(pre, line);
        if (index < lines.length - 1) {
            pre.appendChild(document.createTextNode("\n"));
        }
    });
    return pre;
}

function buildStructuredContent(content) {
    const root = document.createElement("div");
    root.className = "msg-content";

    let currentSection = null;
    let currentList = null;
    let hasSections = false;

    const ensureSection = (title) => {
        const section = document.createElement("div");
        section.className = "section";
        const header = document.createElement("div");
        header.className = "section-title";
        header.textContent = title;
        section.appendChild(header);
        root.appendChild(section);
        currentSection = section;
        currentList = null;
        hasSections = true;
        return section;
    };

    const ensureBody = () => {
        if (!currentSection) {
            currentSection = ensureSection(t("section.default"));
        }
        let body = currentSection.querySelector(".section-body");
        if (!body) {
            body = document.createElement("div");
            body.className = "section-body";
            currentSection.appendChild(body);
        }
        return body;
    };

    const addParagraph = (text) => {
        const body = ensureBody();
        const p = document.createElement("p");
        appendFormattedText(p, text);
        body.appendChild(p);
    };

    const addListItem = (text) => {
        const body = ensureBody();
        if (!currentList) {
            currentList = document.createElement("ul");
            currentList.className = "section-list";
            body.appendChild(currentList);
        }
        const li = document.createElement("li");
        appendFormattedText(li, text);
        currentList.appendChild(li);
    };

    const lines = String(content || "").split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        const trimmed = line.trim();
        if (!trimmed) {
            currentList = null;
            continue;
        }
        if (trimmed.endsWith(":")) {
            const title = trimmed.slice(0, -1).trim();
            if (isSectionHeading(title)) {
                ensureSection(title);
                continue;
            }
        }
        if (trimmed.startsWith("- ")) {
            addListItem(trimmed.slice(2));
            continue;
        }
        addParagraph(trimmed);
    }

    return { element: root, hasSections };
}

function buildMessageContent(role, content, streaming) {
    if (streaming) {
        return buildPreformattedContent(content);
    }
    if (role === "User" || role === "ERROR") {
        return buildPreformattedContent(content);
    }

    const structured = buildStructuredContent(content);
    if (!structured.hasSections) {
        return buildPreformattedContent(content);
    }
    return structured.element;
}

function addMessage(message, options) {
    const role = message.role;
    const content = message.content;
    const at = message.at;
    const round = message.round;
    const phase = message.phase;
    const messageId = message.id;
    const streaming = options && options.streaming;
    const div = document.createElement("div");
    const roleClass = getRoleClass(role);
    if (role === "Codex" || role === "Gemini") {
        removeTypingIndicator(role);
    }

    div.className = `msg ${roleClass}`;
    const meta = document.createElement("div");
    meta.className = "meta";

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = role;

    const time = document.createElement("span");
    time.textContent = at || new Date().toISOString();

    meta.appendChild(badge);
    if (round !== undefined && round !== null) {
        const roundBadge = document.createElement("span");
        roundBadge.className = "round-badge";
        roundBadge.textContent = t("badge.round", { round });
        meta.appendChild(roundBadge);
    }
    if (phase) {
        const phaseLabel = getI18nValue(currentLocale, `badge.phase.${phase}`) || phase;
        const phaseBadge = document.createElement("span");
        phaseBadge.className = "phase-badge";
        phaseBadge.dataset.phase = phase;
        phaseBadge.textContent = phaseLabel;
        meta.appendChild(phaseBadge);
    }
    meta.appendChild(time);

    const body = document.createElement("div");
    body.className = "body";
    body.appendChild(buildMessageContent(role, content, streaming));

    div.appendChild(meta);
    div.appendChild(body);
    if (messageId) {
        div.dataset.messageId = messageId;
    }
    chat.appendChild(div);
    chat.scrollTop = chat.scrollHeight;
    const record = {
        id: messageId,
        role,
        body,
        content: content || "",
        timeEl: time
    };
    if (messageId) {
        streamMessages.set(messageId, record);
    }
    return record;
}

function updateStreamMessage(id, nextContent, options) {
    const record = streamMessages.get(id);
    if (!record) return;
    record.content = nextContent;
    const streaming = options && options.streaming;
    const contentEl = buildMessageContent(record.role, nextContent, streaming);
    record.body.replaceChildren(contentEl);
    if (options && options.at && record.timeEl) {
        record.timeEl.textContent = options.at;
    }
}

function finalizeStreamMessage(id, finalContent, at) {
    updateStreamMessage(id, finalContent, { streaming: false, at });
    streamMessages.delete(id);
}

function setStatus(text) {
    statusEl.textContent = text || "";
}

function formatStatus(msg) {
    if (msg && msg.key) {
        return t(`status.${msg.key}`, msg.vars || {});
    }
    return (msg && msg.text) || "";
}

function setStatusFromMessage(msg) {
    lastStatus = {
        key: msg ? msg.key : undefined,
        vars: msg ? msg.vars : undefined,
        text: msg ? msg.text : undefined,
        round: msg ? msg.round : undefined,
        phase: msg ? msg.phase : undefined
    };
    setStatus(formatStatus(lastStatus));
    setRoundIndicatorFromStatus(lastStatus);
}

function formatRoundIndicator(msg) {
    if (!msg || !roundIndicatorEl) return "";
    if (msg.key === "done" || msg.key === "reset") {
        return t("roundIndicator.idle");
    }
    const phase = msg.phase;
    if (phase === "final" || msg.key === "final") {
        return t("roundIndicator.phase.final");
    }
    if (msg.round) {
        const total = activeRounds || msg.round;
        const roundText = t("roundIndicator.round", { round: msg.round, total });
        const phaseText = phase ? t(`roundIndicator.phase.${phase}`) : "";
        return phaseText ? `${roundText} - ${phaseText}` : roundText;
    }
    return "";
}

function setRoundIndicatorFromStatus(msg) {
    if (!roundIndicatorEl) return;
    roundIndicatorEl.textContent = formatRoundIndicator(msg);
}

function setTurnState(role, state) {
    const el = TURN_ITEMS[role];
    if (!el) return;
    const key = getI18nValue(currentLocale, `state.${state}`) ? state : "thinking";
    el.dataset.state = key;
    const stateEl = el.querySelector(".turn-state");
    if (stateEl) stateEl.textContent = t(`state.${key}`) || key;
}

function setAllIdle() {
    setTurnState("Codex", "idle");
    setTurnState("Gemini", "idle");
}

function refreshTurnStates() {
    Object.entries(TURN_ITEMS).forEach(([role, el]) => {
        const state = el && el.dataset && el.dataset.state ? el.dataset.state : "idle";
        setTurnState(role, state);
    });
}

ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);

    if (msg.type === "hello") {
        const d = msg.defaults || {};
        roundsEl.value = d.rounds ?? 2;
        maxWordsEl.value = d.maxWords ?? 280;
        maxHistoryCharsEl.value = d.maxHistoryChars ?? 12000;
        activeRounds = Number(roundsEl.value);
        if (msg.locale && SUPPORTED_LOCALES.has(msg.locale) && !localStorage.getItem("locale")) {
            applyLocale(msg.locale);
        }
        setStatusFromMessage({ key: "connected" });
        setAllIdle();
        return;
    }

    if (msg.type === "status") {
        setStatusFromMessage(msg);
        if (msg.actor) {
            setTurnState(msg.actor, msg.state || "thinking");
            if (msg.state && msg.state !== "idle") {
                showTypingIndicator(msg.actor, msg.state);
            } else {
                removeTypingIndicator(msg.actor);
            }
        } else if (msg.key === "done") {
            setAllIdle();
            clearTypingIndicators();
        }
        return;
    }

    if (msg.type === "message") {
        addMessage(msg);
        if (msg.role === "Codex" || msg.role === "Gemini") {
            setTurnState(msg.role, "idle");
        }
        return;
    }

    if (msg.type === "message_start") {
        if (msg.role === "Codex" || msg.role === "Gemini") {
            removeTypingIndicator(msg.role);
        }
        addMessage(msg, { streaming: true });
        return;
    }

    if (msg.type === "message_delta") {
        const record = streamMessages.get(msg.id);
        if (!record) return;
        const nextContent = record.content + (msg.delta || "");
        updateStreamMessage(msg.id, nextContent, { streaming: true });
        return;
    }

    if (msg.type === "message_end") {
        if (streamMessages.has(msg.id)) {
            finalizeStreamMessage(msg.id, msg.content || "", msg.at);
        } else {
            addMessage(msg);
        }
        if (msg.role === "Codex" || msg.role === "Gemini") {
            setTurnState(msg.role, "idle");
            removeTypingIndicator(msg.role);
        }
        return;
    }

    if (msg.type === "error") {
        addMessage({ role: "ERROR", content: msg.message || t("error.unknown"), at: msg.at });
        setStatusFromMessage({ key: "error" });
        setAllIdle();
        clearTypingIndicators();
        return;
    }
});

if (localeSelectEl) {
    localeSelectEl.addEventListener("change", () => {
        const nextLocale = localeSelectEl.value;
        localStorage.setItem("locale", nextLocale);
        applyLocale(nextLocale);
    });
}

form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;

    clearTypingIndicators();
    activeRounds = Number(roundsEl.value);
    ws.send(JSON.stringify({
        type: "userMessage",
        text,
        locale: currentLocale,
        rounds: Number(roundsEl.value),
        maxWords: Number(maxWordsEl.value),
        maxHistoryChars: Number(maxHistoryCharsEl.value)
    }));

    input.value = "";
    input.focus();
});

resetBtn.addEventListener("click", () => {
    ws.send(JSON.stringify({ type: "reset" }));
    chat.innerHTML = "";
    streamMessages.clear();
    clearTypingIndicators();
    setStatusFromMessage({ key: "reset" });
    setAllIdle();
});
