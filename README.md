# AI-Debater

Web UI that runs a structured debate between Codex CLI and Gemini CLI for a single user question.
Each round has two responses, order is randomized per debate, and both sides end with a final
statement. Responses are formatted into sections for readability and a turn indicator shows
who is thinking or writing.

## Features
- Randomized opening speaker per debate
- Structured output (sections and bullet lists)
- Streaming responses (see output immediately)
- Turn indicator (thinking / writing / idle)
- Locale switcher (de/en) for UI and prompt language
- Word limit enforced server-side
- Final statements after the last round
- Runs in a temp workspace by default

## Requirements
- Node.js 18+ (ESM)
- Codex CLI installed and logged in
- Gemini CLI installed and logged in

Both CLIs must be available in `PATH` or configured via environment variables.

## Install
```bash
npm install
```

## Run
```bash
npm start
```
Open `http://localhost:3000`.

## Screenshot
![Debate UI](docs/screenshot.svg)

## How Rounds Work
- A debate has `rounds` total rounds.
- Round 1: random speaker opens, the other immediately rebuts.
- Rounds 2..N: both sides rebut.
- After the last round, both sides give a final statement.

Each round contains two responses (one per model).

## Localization
- UI language can be switched between German and English in the header.
- The selected locale is sent with each prompt so model outputs match the UI.
- Locale preference is stored in `localStorage`.

## Configuration
Environment variables (optional):

| Name | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `CODEX_BIN` | `codex` | Codex CLI binary |
| `GEMINI_BIN` | `gemini` | Gemini CLI binary |
| `ROUNDS` | `2` | Total rounds per debate |
| `MAX_WORDS` | `280` | Max words per response (hard capped server-side) |
| `MAX_HISTORY_CHARS` | `12000` | Max history length included in prompts |
| `TIMEOUT_MS` | `300000` | Per-call timeout |
| `WORKSPACE` | unset | Working directory for CLI calls; temp dir if unset |
| `DEBUG` | unset | Set to `1` for server debug logs |

Example (PowerShell):
```powershell
$env:ROUNDS="3"; $env:MAX_WORDS="180"; npm start
```

## Troubleshooting
- Make sure both CLIs run from the terminal: `codex --help`, `gemini --help`.
- If Gemini errors about arguments, verify `GEMINI_BIN` is just `gemini` (no flags).
- Enable debug logs: `DEBUG=1` to see the exact CLI args used.

## Notes
- The server invokes CLIs on your machine. Prompts forbid tool actions, but always run in a
  safe environment.

## License
MIT. See `LICENSE`.
