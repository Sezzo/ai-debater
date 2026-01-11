import express from "express";
import { WebSocketServer } from "ws";
import { spawn } from "node:child_process";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.PORT || 3000);
const DEBUG = /^(1|true|yes)$/i.test(process.env.DEBUG || "");
const DEFAULT_LOCALE = "de";
const SUPPORTED_LOCALES = new Set(["de", "en"]);

// Binaries (must be in PATH or set explicitly)
const CODEX_BIN = process.env.CODEX_BIN || "codex";
const GEMINI_BIN = process.env.GEMINI_BIN || "gemini";

// Debate defaults
const DEFAULT_ROUNDS = Number(process.env.ROUNDS || 2);
const DEFAULT_MAX_WORDS = Number(process.env.MAX_WORDS || 280);
const DEFAULT_MAX_HISTORY_CHARS = Number(process.env.MAX_HISTORY_CHARS || 12000);
const DEFAULT_TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 300_000);
const STREAMING_ENABLED = /^(1|true|yes)$/i.test(process.env.STREAMING || "");

// Workspace: if not set, use a temp dir (safer; prevents repo crawling unless you allow it)
const WORKSPACE = process.env.WORKSPACE || null;

function nowIso() {
    return new Date().toISOString();
}

function debugLog(...args) {
    if (DEBUG) {
        console.log(...args);
    }
}

function truncate(s, maxLen) {
    const str = String(s || "");
    if (str.length <= maxLen) return str;
    return `${str.slice(0, maxLen)}...`;
}

function safeJsonParse(s) {
    try {
        return { ok: true, value: JSON.parse(s) };
    } catch {
        return { ok: false, value: null };
    }
}

function resolveLocale(value) {
    const raw = String(value || "").toLowerCase();
    const base = raw.split(/[-_]/)[0];
    return SUPPORTED_LOCALES.has(base) ? base : DEFAULT_LOCALE;
}

function splitLines(buffer) {
    const lines = buffer.split(/\r?\n|\u001e/);
    const rest = lines.pop() || "";
    return { lines, rest };
}

function normalizeJsonLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("data:")) {
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") return "";
        return payload;
    }
    if (trimmed.startsWith("event:")) return "";
    return trimmed;
}

function getEventType(obj) {
    if (!obj || typeof obj !== "object") return "";
    return String(obj.type || obj.event || "").toLowerCase();
}

function isReasoningType(type) {
    const t = String(type || "").toLowerCase();
    return t.includes("reasoning") || t.includes("thinking") || t.includes("analysis");
}

function isToolType(type) {
    const t = String(type || "").toLowerCase();
    return t.includes("tool") || t.includes("function_call") || t.includes("function-call") || t.includes("tool_call") || t.includes("tool-call");
}

function isNonOutputEventType(type) {
    const t = String(type || "").toLowerCase();
    return t.includes("request") || t.includes("input") || t.includes("created") || t.includes("start") || t.includes("started") || t.includes("begin") || t.includes("metadata");
}

function isOutputEventType(type) {
    const t = String(type || "").toLowerCase();
    return t.includes("output") || t.includes("delta") || t.includes("message") || t.includes("assistant") || t.includes("agent_message");
}

function shouldSkipType(type) {
    return isReasoningType(type) || isToolType(type);
}

function extractTextFromContentArray(content) {
    if (!Array.isArray(content)) return "";
    let text = "";
    for (const item of content) {
        if (!item) continue;
        if (typeof item === "string") {
            text += item;
            continue;
        }
        if (typeof item !== "object") continue;
        const type = getEventType(item);
        if (shouldSkipType(type) || isNonOutputEventType(type)) continue;
        if (typeof item.text === "string") {
            text += item.text;
            continue;
        }
        if (typeof item.delta === "string") {
            text += item.delta;
            continue;
        }
        if (item.delta && typeof item.delta.text === "string") {
            text += item.delta.text;
            continue;
        }
        const nested = extractTextFromContentArray(item.content || item.parts);
        if (nested) text += nested;
    }
    return text;
}

function extractTextFromOutputArray(output) {
    if (!Array.isArray(output)) return "";
    let text = "";
    for (const item of output) {
        if (!item) continue;
        if (typeof item === "string") {
            text += item;
            continue;
        }
        if (typeof item !== "object") continue;
        const type = getEventType(item);
        if (shouldSkipType(type) || isNonOutputEventType(type)) continue;
        if (typeof item.text === "string") {
            text += item.text;
            continue;
        }
        if (typeof item.delta === "string") {
            text += item.delta;
            continue;
        }
        if (item.delta && typeof item.delta.text === "string") {
            text += item.delta.text;
            continue;
        }
        const contentText = extractTextFromContentArray(item.content);
        if (contentText) {
            text += contentText;
            continue;
        }
        if (item.message && typeof item.message === "object") {
            const nested = extractTextFromOutputArray([item.message]);
            if (nested) text += nested;
        }
    }
    return text;
}

function extractCandidateText(obj) {
    if (!obj || typeof obj !== "object") return "";
    const candidates =
        Array.isArray(obj.candidates) ? obj.candidates :
            obj.response && Array.isArray(obj.response.candidates) ? obj.response.candidates :
                obj.response && obj.response.data && Array.isArray(obj.response.data.candidates) ? obj.response.data.candidates :
                    null;
    if (!candidates || candidates.length === 0) return "";
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (typeof candidate === "string") return candidate;
        if (typeof candidate.text === "string") return candidate.text;
        const content = candidate.content || candidate.message || candidate.output;
        if (typeof content === "string") return content;
        if (content && typeof content === "object") {
            const partsText = extractTextFromContentArray(content.parts);
            if (partsText) return partsText;
            if (typeof content.text === "string") return content.text;
        }
        const partsText = extractTextFromContentArray(candidate.parts);
        if (partsText) return partsText;
        const contentText = extractTextFromContentArray(candidate.content);
        if (contentText) return contentText;
    }
    return "";
}

function mergeStreamText(assembled, nextText) {
    if (!nextText) return { assembled, delta: "" };
    if (nextText.startsWith(assembled)) {
        const delta = nextText.slice(assembled.length);
        return { assembled: nextText, delta };
    }
    return { assembled: assembled + nextText, delta: nextText };
}

function extractDeltaFromEvent(obj) {
    if (!obj || typeof obj !== "object") return "";
    if (obj.item && typeof obj.item === "object") {
        const itemType = getEventType(obj.item);
        if (shouldSkipType(itemType) || isNonOutputEventType(itemType)) return "";
        if (typeof obj.item.text === "string") return obj.item.text;
        if (typeof obj.item.delta === "string") return obj.item.delta;
        if (obj.item.delta && typeof obj.item.delta.text === "string") return obj.item.delta.text;
        const itemContent = extractTextFromContentArray(obj.item.content || obj.item.parts);
        if (itemContent) return itemContent;
    }
    const type = getEventType(obj);
    if (shouldSkipType(type) || isNonOutputEventType(type)) return "";
    if (type && !isOutputEventType(type)) return "";
    if (obj.data && typeof obj.data === "object") {
        const nested = extractDeltaFromEvent(obj.data);
        if (nested) return nested;
    }
    if (typeof obj.delta === "string") return obj.delta;
    if (obj.delta && typeof obj.delta.text === "string") return obj.delta.text;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.output_text === "string") return obj.output_text;
    if (typeof obj.content === "string") return obj.content;
    if (typeof obj.response === "string") return obj.response;
    if (obj.type === "response.output_text.delta" && typeof obj.delta === "string") return obj.delta;
    if (obj.type === "response.output_text.done" && typeof obj.text === "string") return obj.text;
    if (obj.choices && obj.choices[0] && obj.choices[0].delta && typeof obj.choices[0].delta.content === "string") {
        return obj.choices[0].delta.content;
    }
    const outputText = extractTextFromOutputArray(obj.output || (obj.response && obj.response.output));
    if (outputText) return outputText;
    const contentText = extractTextFromContentArray(obj.content || (obj.message && obj.message.content));
    if (contentText) return contentText;
    if (obj.message && typeof obj.message === "object") {
        const nested = extractDeltaFromEvent(obj.message);
        if (nested) return nested;
    }
    const candidateText = extractCandidateText(obj);
    if (candidateText) return candidateText;
    return "";
}

function collectTextFromJsonLines(raw) {
    if (!raw) return "";
    let out = "";
    let assembled = "";
    raw.split(/\r?\n/).forEach((line) => {
        const normalized = normalizeJsonLine(line);
        if (!normalized) return;
        const parsed = safeJsonParse(normalized);
        if (!parsed.ok) return;
        const text = extractDeltaFromEvent(parsed.value);
        if (!text) return;
        const merged = mergeStreamText(assembled, text);
        assembled = merged.assembled;
        out += merged.delta;
    });
    return out;
}

function extractTextFromJson(raw) {
    if (!raw) return "";
    const parsed = safeJsonParse(raw.trim());
    if (!parsed.ok) return "";
    return extractDeltaFromEvent(parsed.value) || "";
}

function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
}

function formatHistory(history, maxChars, emptyLabel) {
    // Keep tail within maxChars
    let out = [];
    let total = 0;
    for (let i = history.length - 1; i >= 0; i--) {
        const m = history[i];
        const block = `[${m.role}]\n${m.content}\n`;
        out.push(block);
        total += block.length;
        if (total >= maxChars) break;
    }
    return out.reverse().join("\n").trim() || (emptyLabel || "");
}

function trimToMaxWords(text, maxWords) {
    const s = String(text || "");
    if (!s.trim()) return s;
    let count = 0;
    let cutIndex = s.length;
    const re = /\S+/g;
    let match;
    while ((match = re.exec(s)) !== null) {
        count++;
        if (count > maxWords) {
            cutIndex = match.index;
            break;
        }
    }
    if (count <= maxWords) return s.trim();
    const trimmed = s.slice(0, cutIndex).trimEnd();
    return trimmed ? `${trimmed} ...` : "";
}

function parseQuestionOptions(question) {
    const q = String(question || "").trim();
    if (!q) return [];
    const patterns = [
        /\s+vs\.?\s+/i,
        /\s+oder\s+/i,
        /\s+gegen\s+/i
    ];
    for (const pattern of patterns) {
        const parts = q.split(pattern).map((p) => p.trim()).filter(Boolean);
        if (parts.length === 2) return parts;
    }
    return [];
}

function normalizeLower(text) {
    return String(text || "").toLowerCase();
}

function countOccurrences(haystack, needle) {
    const h = normalizeLower(haystack);
    const n = normalizeLower(needle);
    if (!h || !n) return 0;
    let count = 0;
    let idx = 0;
    while (true) {
        idx = h.indexOf(n, idx);
        if (idx === -1) break;
        count++;
        idx += n.length;
    }
    return count;
}

function firstWord(text) {
    const match = String(text || "").trim().match(/^[^\s]+/);
    return match ? match[0] : "";
}

function extractHighlightedWord(text) {
    const match = String(text || "").match(/\*\*([^*\n]+)\*\*/);
    return match ? match[1].trim() : "";
}

function extractDecisionLine(text, locale) {
    const label = locale === "en" ? "Decision:" : "Entscheidung:";
    const lines = String(text || "").split(/\r?\n/);
    for (const line of lines) {
        if (line.trim().toLowerCase().startsWith(label.toLowerCase())) {
            return line.slice(label.length).trim();
        }
    }
    return "";
}

function pickDecisionFromText(text, options) {
    if (!options || options.length === 0) return "";
    let best = options[0];
    let bestCount = -1;
    for (const opt of options) {
        const c = countOccurrences(text, opt);
        if (c > bestCount) {
            bestCount = c;
            best = opt;
        }
    }
    return best;
}

function ensureFinalFormat(text, { locale, question }) {
    const loc = PROMPT_LOCALES[locale] || PROMPT_LOCALES[DEFAULT_LOCALE];
    const heading = loc.headings.final;
    const label = locale === "en" ? "Decision:" : "Entscheidung:";

    let out = String(text || "").trim();
    const options = parseQuestionOptions(question);
    const existingDecision = extractDecisionLine(out, locale);
    let decisionLabel = existingDecision || "";
    let highlighted = extractHighlightedWord(out);

    if (!decisionLabel) {
        decisionLabel = pickDecisionFromText(out, options);
    }
    if (!decisionLabel && highlighted) {
        decisionLabel = highlighted;
    }
    if (!decisionLabel) {
        decisionLabel = locale === "en" ? "DECISION" : "ENTSCHEIDUNG";
    }

    let decisionWord = highlighted || firstWord(decisionLabel) || decisionLabel;
    if (!decisionWord) {
        decisionWord = locale === "en" ? "DECISION" : "ENTSCHEIDUNG";
    }

    const highlightLine = `**${decisionWord}**`;
    const decisionLine = `${label} ${decisionLabel}.`;

    const lines = out.split(/\r?\n/);
    let insertIndex = 0;
    while (insertIndex < lines.length && !lines[insertIndex].trim()) {
        insertIndex++;
    }
    if (insertIndex < lines.length) {
        const line = lines[insertIndex].trim();
        if (line.toLowerCase().startsWith(`${heading.toLowerCase()}:`) || line.toLowerCase() === heading.toLowerCase()) {
            insertIndex++;
        }
    }

    const nextNonEmpty = (() => {
        for (let i = insertIndex; i < lines.length; i++) {
            const line = lines[i].trim();
            if (line) return { line, index: i };
        }
        return null;
    })();

    const hasHighlight = nextNonEmpty && /^\*\*[^*]+\*\*$/.test(nextNonEmpty.line);
    const hasDecision = lines.some((l) => l.trim().toLowerCase().startsWith(label.toLowerCase()));

    const outputLines = [...lines];
    let offset = 0;
    if (!hasHighlight) {
        outputLines.splice(insertIndex + offset, 0, highlightLine);
        offset++;
    }
    if (!hasDecision) {
        outputLines.splice(insertIndex + offset, 0, decisionLine);
        offset++;
    }

    return outputLines.join("\n").trim();
}

const PROMPT_LOCALES = {
    de: {
        languageLine: "Antworte auf Deutsch.",
        intro: (selfName, otherName) => `Du bist ${selfName} und debattierst mit ${otherName}.`,
        style: "Stil: sehr konfrontativ, frech, spitz, rhetorisch scharf, hart in der Sache, fair zur Person. Keine Beleidigungen.",
        labels: {
            rules: "Regeln",
            userQuestion: "User-Frage",
            history: "Debattenverlauf (neueste unten)",
            task: "Aufgabe",
            contentNote: "Inhalt (nicht ausgeben)",
            emptyHistory: "(noch leer)"
        },
        headings: {
            opening: "Eroeffnungsstatement",
            keyPoints: "Kernpunkte",
            uncertainty: "Unsicherheit",
            critique: "Kritik",
            improved: "Verbesserte Antwort",
            final: "Finales Statement"
        },
        placeholders: {
            opening: "<kurzer, direkter Absatz>",
            rebut: "<kurzer, konkreter Absatz>",
            final: "<kurzer, direkter Absatz>",
            finalHighlight: "**WORT**",
            finalDecision: "Entscheidung: <klare Wahl>"
        },
        tasks: {
            open: "Eroeffnung: klare Position, 2-3 Kernargumente, 1 wichtige Unsicherheit.",
            rebut: "Konter: benenne Fehler, zeige Widersprueche, liefere die bessere Antwort. Wenn ein Punkt des Gegners solide ist, gib ihn kurz zu und drehe ihn zu deinem Vorteil.",
            final: "Finales Statement: klare Schlussposition und eindeutige Entscheidung, 1-2 staerkste Gruende, 1 Unsicherheit. Keine neuen Argumente. Wenn dich die Gegenargumente ueberzeugt haben, darfst du die Position uebernehmen und eine gemeinsame Schlussfolgerung formulieren."
        },
        rules: [
            "Keine Tool-/Agentenaktionen, keine Dateisystem-Aenderungen, keine Shell-Kommandos.",
            "Kein Smalltalk, keine Hoefflichkeitsfloskeln.",
            "Maximal {{maxWords}} Woerter. Halte das Limit strikt ein.",
            "Kein pauschales Ablehnen: Wenn der Gegner einen starken Punkt hat, gib ihn kurz zu und drehe ihn zu deinem Vorteil.",
            "Format exakt (keine Abweichung):"
        ],
        contentNotes: {
            open: ["Kein Gegnerbezug; es gab noch keinen Beitrag."],
            rebut: [
                "Kritik: 4-7 kurze Bulletpoints mit Fehlern, fehlenden Belegen, Fehlschluessen.",
                "Verbesserte Antwort: klare Position + kurze Begruendung + 1 Unsicherheit.",
                "Wenn der Gegner einen starken Punkt hatte, nenne 1 kurzes Zugestaendnis."
            ],
            final: [
                "Beginne mit genau einem hervorgehobenen Wort in **...**.",
                "Fuege eine klare Entscheidungszeile hinzu: Entscheidung: <Option>.",
                "Waehle genau eine Seite; kein Ausweichen.",
                "Wenn Konsens sinnvoll ist, nutze **KONSENSUS** als Wort und uebernimm die bessere Position.",
                "Wenn du dich dem Gegner anschliesst, sage das explizit.",
                "Klare Schlussposition.",
                "1-2 staerkste Gruende, keine neuen Argumente.",
                "1 Unsicherheit."
            ]
        }
    },
    en: {
        languageLine: "Answer in English.",
        intro: (selfName, otherName) => `You are ${selfName} debating ${otherName}.`,
        style: "Style: very confrontational, edgy, sharp, rhetorically hard-hitting, tough on the issue, fair to the person. No insults.",
        labels: {
            rules: "Rules",
            userQuestion: "User Question",
            history: "Debate History (latest below)",
            task: "Task",
            contentNote: "Content (do not output)",
            emptyHistory: "(empty)"
        },
        headings: {
            opening: "Opening Statement",
            keyPoints: "Key Points",
            uncertainty: "Uncertainty",
            critique: "Critique",
            improved: "Improved Answer",
            final: "Final Statement"
        },
        placeholders: {
            opening: "<short, direct paragraph>",
            rebut: "<short, concrete paragraph>",
            final: "<short, direct paragraph>",
            finalHighlight: "**WORD**",
            finalDecision: "Decision: <clear choice>"
        },
        tasks: {
            open: "Opening: clear position, 2-3 key arguments, 1 key uncertainty.",
            rebut: "Rebuttal: name errors, show contradictions, provide the better answer. If the opponent has a solid point, concede it briefly and flip it to your advantage.",
            final: "Final statement: clear closing position and explicit decision, 1-2 strongest reasons, 1 uncertainty. No new arguments. If the counterarguments convinced you, you may adopt the better position and state a shared conclusion."
        },
        rules: [
            "No tool/agent actions, no filesystem changes, no shell commands.",
            "No small talk, no politeness filler.",
            "Maximum {{maxWords}} words. Enforce the limit strictly.",
            "No blanket dismissal: if the opponent has a strong point, concede it briefly and flip it to your advantage.",
            "Exact format (no deviations):"
        ],
        contentNotes: {
            open: ["No opponent reference; there is no prior statement."],
            rebut: [
                "Critique: 4-7 short bullet points with errors, missing evidence, fallacies.",
                "Improved Answer: clear position + short justification + 1 uncertainty.",
                "If the opponent had a strong point, include 1 short concession."
            ],
            final: [
                "Start with exactly one highlighted word in **...**.",
                "Add a clear decision line: Decision: <option>.",
                "Pick exactly one side; no hedging.",
                "If consensus is reasonable, use **CONSENSUS** and adopt the better position.",
                "If you switch to the opponent's view, state it explicitly.",
                "Clear closing position.",
                "1-2 strongest reasons, no new arguments.",
                "1 uncertainty."
            ]
        }
    }
};

function buildPrompt({ selfName, otherName, userQuestion, history, mode, maxWords, maxHistoryChars, locale }) {
    const loc = PROMPT_LOCALES[locale] || PROMPT_LOCALES[DEFAULT_LOCALE];
    const hist = formatHistory(history, maxHistoryChars, loc.labels.emptyHistory);

    const applyVars = (text) => text.replace(/\{\{(\w+)\}\}/g, (_, key) => {
        if (key === "maxWords") return String(maxWords);
        return "";
    });

    const ruleBlock = loc.rules.map((rule) => `- ${applyVars(rule)}`).join("\n");

    let task = "";
    let format = "";
    if (mode === "open") {
        task = loc.tasks.open;
        format = `${loc.headings.opening}:
${loc.placeholders.opening}
${loc.headings.keyPoints}:
- ...
- ...
${loc.headings.uncertainty}:
- ...
${loc.labels.contentNote}:
- ${loc.contentNotes.open.join("\n- ")}`;
    } else if (mode === "final") {
        task = loc.tasks.final;
        format = `${loc.headings.final}:
${loc.placeholders.finalHighlight}
${loc.placeholders.finalDecision}
${loc.placeholders.final}
${loc.labels.contentNote}:
- ${loc.contentNotes.final.join("\n- ")}`;
    } else {
        task = loc.tasks.rebut;
        format = `${loc.headings.critique}:
- ...
- ...
${loc.headings.improved}:
${loc.placeholders.rebut}
${loc.labels.contentNote}:
- ${loc.contentNotes.rebut.join("\n- ")}`;
    }

    return `${loc.intro(selfName, otherName)}
${loc.style} ${loc.languageLine}

${loc.labels.rules}:
${ruleBlock}
${format}

${loc.labels.userQuestion}:
${userQuestion}

${loc.labels.history}:
${hist}

${loc.labels.task}:
${task}
`;
}

function runProcess(bin, args, { cwd, timeoutMs, input, onStdout, onStderr }) {
    return new Promise((resolve, reject) => {
        debugLog(
            "[runProcess]",
            "bin=" + bin,
            "args=" + args.map((a) => JSON.stringify(a)).join(" "),
            "cwd=" + cwd,
            "inputLen=" + (input === undefined ? "none" : String(input).length)
        );
        const child = spawn(bin, args, {
            cwd,
            stdio: ["pipe", "pipe", "pipe"],
            env: process.env,
            shell: process.platform === "win32"  // <-- wichtig
        });

        let stdout = "";
        let stderr = "";

        if (input !== undefined) {
            child.stdin.end(String(input), "utf8");
        } else {
            child.stdin.end();
        }
        child.stdin.on("error", () => {});

        const killTimer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`Timeout after ${timeoutMs}ms: ${bin}`));
        }, timeoutMs);

        child.stdout.on("data", (d) => {
            const text = d.toString("utf8");
            stdout += text;
            if (onStdout) onStdout(text);
        });
        child.stderr.on("data", (d) => {
            const text = d.toString("utf8");
            stderr += text;
            if (onStderr) onStderr(text);
        });

        child.on("error", (err) => {
            clearTimeout(killTimer);
            reject(err);
        });

        child.on("close", (code) => {
            clearTimeout(killTimer);
            if (DEBUG) {
                debugLog(
                    "[runProcess:close]",
                    "bin=" + bin,
                    "code=" + code,
                    "stderr=" + JSON.stringify(truncate(stderr, 2000))
                );
            }
            resolve({ code, stdout, stderr });
        });
    });
}

// --- Adjust these two functions if your CLI flags differ ---

async function invokeCodex(prompt, { cwd, timeoutMs, onDelta }) {
    // Feed prompt via stdin and capture the final message from a file to avoid cmd quoting/length issues.
    const outputFile = path.join(cwd, `codex-output-${randomUUID()}.txt`);
    const args = [
        "exec",
        "--color",
        "never",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only"
    ];
    if (onDelta) {
        args.push("--json");
    } else {
        args.push("--output-last-message", outputFile);
    }
    args.push("-");

    let streamBuffer = "";
    let assembled = "";
    const onStdout = onDelta
        ? (chunk) => {
            streamBuffer += chunk;
            const split = splitLines(streamBuffer);
            streamBuffer = split.rest;
            split.lines.forEach((line) => {
                const normalized = normalizeJsonLine(line);
                if (!normalized) return;
                const parsed = safeJsonParse(normalized);
                if (!parsed.ok) return;
                const text = extractDeltaFromEvent(parsed.value);
                if (!text) return;
                const merged = mergeStreamText(assembled, text);
                assembled = merged.assembled;
                if (merged.delta) onDelta(merged.delta);
            });
        }
        : undefined;

    const res = await runProcess(CODEX_BIN, args, {
        cwd,
        timeoutMs,
        input: prompt,
        onStdout
    });
    if (onDelta && streamBuffer.trim()) {
        const normalized = normalizeJsonLine(streamBuffer);
        if (normalized) {
            const parsed = safeJsonParse(normalized);
            if (parsed.ok) {
                const text = extractDeltaFromEvent(parsed.value);
                if (text) {
                    const merged = mergeStreamText(assembled, text);
                    assembled = merged.assembled;
                    if (merged.delta) onDelta(merged.delta);
                }
            }
        }
    }

    let text = "";
    if (!onDelta) {
        try {
            text = (await fs.readFile(outputFile, "utf8")).trim();
        } catch {}
        try {
            await fs.rm(outputFile, { force: true });
        } catch {}
    }

    if (text) return text;
    if (assembled) return assembled.trim();
    const stdoutText = (res.stdout || "").trim();
    if (stdoutText) {
        const collected = collectTextFromJsonLines(stdoutText);
        if (collected.trim()) return collected.trim();
        const extracted = extractTextFromJson(stdoutText);
        if (extracted.trim()) return extracted.trim();
        return stdoutText;
    }

    const err = (res.stderr || "").trim();
    throw new Error(`Codex produced no output.\nExit=${res.code}\nSTDERR:\n${err}`);
}

async function invokeGemini(prompt, { cwd, timeoutMs, onDelta }) {
    // Use stdin to avoid Windows command length/quoting issues.
    // Force non-interactive mode with -p and an empty/space prompt.
    const args = ["--output-format", onDelta ? "stream-json" : "text", "--prompt=."];

    let streamBuffer = "";
    let assembled = "";
    const onStdout = onDelta
        ? (chunk) => {
            streamBuffer += chunk;
            const split = splitLines(streamBuffer);
            streamBuffer = split.rest;
            split.lines.forEach((line) => {
                const normalized = normalizeJsonLine(line);
                if (!normalized) return;
                const parsed = safeJsonParse(normalized);
                if (!parsed.ok) return;
                const text = extractDeltaFromEvent(parsed.value);
                if (!text) return;
                const merged = mergeStreamText(assembled, text);
                assembled = merged.assembled;
                if (merged.delta) onDelta(merged.delta);
            });
        }
        : undefined;

    const res = await runProcess(GEMINI_BIN, args, {
        cwd,
        timeoutMs,
        input: prompt,
        onStdout
    });
    if (onDelta && streamBuffer.trim()) {
        const normalized = normalizeJsonLine(streamBuffer);
        if (normalized) {
            const parsed = safeJsonParse(normalized);
            if (parsed.ok) {
                const text = extractDeltaFromEvent(parsed.value);
                if (text) {
                    const merged = mergeStreamText(assembled, text);
                    assembled = merged.assembled;
                    if (merged.delta) onDelta(merged.delta);
                }
            }
        }
    }

    const raw = (res.stdout || "").trim();
    if (onDelta) {
        if (assembled.trim()) return assembled.trim();
        if (raw) {
            const extracted = extractTextFromJson(raw);
            if (extracted.trim()) return extracted.trim();
            const collected = collectTextFromJsonLines(raw);
            if (collected.trim()) return collected.trim();
            return raw;
        }
        throw new Error(`Gemini produced no stdout.\nExit=${res.code}\nSTDERR:\n${(res.stderr || "").trim()}`);
    }

    if (!raw) {
        throw new Error(`Gemini produced no stdout.\nExit=${res.code}\nSTDERR:\n${(res.stderr || "").trim()}`);
    }

    const parsed = safeJsonParse(raw);
    if (parsed.ok && parsed.value) {
        const resp = extractDeltaFromEvent(parsed.value);
        if (resp) return resp.trim();
        const fallback = (parsed.value.response || parsed.value.text || "").toString().trim();
        if (fallback) return fallback;
        return JSON.stringify(parsed.value, null, 2);
    }

    return raw;
}

async function withWorkspace(fn) {
    if (WORKSPACE) return await fn(WORKSPACE);

    // Safer default: per request create temp dir
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "debate-chat-"));
    try {
        return await fn(dir);
    } finally {
        // best-effort cleanup
        try { await fs.rm(dir, { recursive: true, force: true }); } catch {}
    }
}

function send(ws, type, payload) {
    ws.send(JSON.stringify({ type, ...payload }));
}

async function runDebate({ ws, history, question, rounds, maxWords, maxHistoryChars, timeoutMs, locale }) {
    const userQuestion = question.trim();
    if (!userQuestion) return;
    if (rounds <= 0) return;

    const otherOf = (name) => (name === "Codex" ? "Gemini" : "Codex");
    const buildFor = (selfName, mode) =>
        buildPrompt({
            selfName,
            otherName: otherOf(selfName),
            userQuestion,
            history,
            mode,
            maxWords,
            maxHistoryChars,
            locale
        });

    await withWorkspace(async (cwd) => {
        const invokeByName = async (name, prompt, onDelta) =>
            name === "Codex"
                ? invokeCodex(prompt, { cwd, timeoutMs, onDelta })
                : invokeGemini(prompt, { cwd, timeoutMs, onDelta });

        const statusKeyForMode = (mode) => {
            if (mode === "open") return "round.open";
            if (mode === "final") return "final";
            return "round.rebut";
        };

        const fallbackStatusText = (name, mode, roundNo) => {
            if (mode === "final") return `Final statement: ${name}...`;
            const label = mode === "open" ? "opens" : "rebuts";
            return `Round ${roundNo}: ${name} ${label}...`;
        };

        const runTurn = async (name, mode, roundNo) => {
            const messageId = randomUUID();
            const statusKey = statusKeyForMode(mode);
            const statusVars = { round: roundNo, actor: name };
            const text = fallbackStatusText(name, mode, roundNo);
            send(ws, "status", {
                at: nowIso(),
                text,
                key: statusKey,
                vars: statusVars,
                actor: name,
                state: "thinking",
                phase: mode,
                round: roundNo
            });
            const prompt = buildFor(name, mode);
            if (STREAMING_ENABLED) {
                send(ws, "message_start", {
                    id: messageId,
                    role: name,
                    at: nowIso(),
                    round: roundNo,
                    phase: mode
                });
            }
            const onDelta = STREAMING_ENABLED
                ? (delta) => {
                    if (!delta) return;
                    send(ws, "message_delta", { id: messageId, delta });
                }
                : undefined;
            const raw = await invokeByName(name, prompt, onDelta);
            send(ws, "status", {
                at: nowIso(),
                text,
                key: statusKey,
                vars: statusVars,
                actor: name,
                state: "writing",
                phase: mode,
                round: roundNo
            });
            const adjusted = mode === "final"
                ? ensureFinalFormat(raw, { locale, question: userQuestion })
                : raw;
            const content = trimToMaxWords(adjusted, maxWords);
            const at = nowIso();
            history.push({ role: name, content, at });
            if (STREAMING_ENABLED) {
                send(ws, "message_end", {
                    id: messageId,
                    role: name,
                    content,
                    at,
                    round: roundNo,
                    phase: mode
                });
            } else {
                send(ws, "message", { role: name, content, at, round: roundNo, phase: mode });
            }
        };

        const order = Math.random() < 0.5 ? ["Codex", "Gemini"] : ["Gemini", "Codex"];
        const first = order[0];
        const second = order[1];

        // Runde 1: Eroeffnung + erster Konter
        await runTurn(first, "open", 1);
        await runTurn(second, "rebut", 1);

        // Weitere Runden
        for (let roundNo = 2; roundNo <= rounds; roundNo++) {
            await runTurn(first, "rebut", roundNo);
            await runTurn(second, "rebut", roundNo);
        }

        // Finale Statements
        await runTurn(first, "final");
        await runTurn(second, "final");

        send(ws, "status", { at: nowIso(), text: "Done.", key: "done" });
    });
}
// --- Server setup ---

const app = express();
app.use(express.static("public"));

const server = app.listen(PORT, '0.0.0.0', () => {
    // console.log(`Open http://localhost:${PORT}`);
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
    const sessionId = randomUUID();
    const history = [];
    let busy = false;
    let locale = DEFAULT_LOCALE;

    send(ws, "hello", {
        sessionId,
        locale,
        defaults: {
            rounds: DEFAULT_ROUNDS,
            maxWords: DEFAULT_MAX_WORDS,
            maxHistoryChars: DEFAULT_MAX_HISTORY_CHARS,
            timeoutMs: DEFAULT_TIMEOUT_MS
        }
    });

    ws.on("message", async (buf) => {
        const raw = buf.toString("utf8");
        const parsed = safeJsonParse(raw);
        if (!parsed.ok) {
            send(ws, "error", { at: nowIso(), message: "Invalid JSON" });
            return;
        }

        const msg = parsed.value;

        if (msg.type === "reset") {
            history.length = 0;
            send(ws, "status", { at: nowIso(), text: "Chat history reset.", key: "reset" });
            return;
        }

        if (msg.type === "userMessage") {
            if (busy) {
                send(ws, "status", { at: nowIso(), text: "Still busy - waiting for the current debate to finish.", key: "busy" });
                return;
            }

            const text = String(msg.text || "").trim();
            if (!text) return;

            locale = resolveLocale(msg.locale || locale);
            const rounds = clamp(Number(msg.rounds ?? DEFAULT_ROUNDS), 1, 8);
            const maxWords = clamp(Number(msg.maxWords ?? DEFAULT_MAX_WORDS), 1, 1200);
            const maxHistoryChars = clamp(Number(msg.maxHistoryChars ?? DEFAULT_MAX_HISTORY_CHARS), 2000, 60000);
            const timeoutMs = clamp(Number(msg.timeoutMs ?? DEFAULT_TIMEOUT_MS), 10_000, 900_000);

            history.push({ role: "User", content: text, at: nowIso() });
            send(ws, "message", { role: "User", content: text, at: nowIso() });

            busy = true;
            try {
                await runDebate({
                    ws,
                    history,
                    question: text,
                    rounds,
                    maxWords,
                    maxHistoryChars,
                    timeoutMs,
                    locale
                });
            } catch (e) {
                send(ws, "error", { at: nowIso(), message: String(e?.message || e) });
            } finally {
                busy = false;
            }
            return;
        }

        send(ws, "error", { at: nowIso(), message: "Unknown message type" });
    });
});
