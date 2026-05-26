# ELYS Edge — Connecteur Local Universel

> Bridge any AI to any web app — **100% on-device**. No cloud, no stored
> credentials, no data leaving the machine.

ELYS Edge keeps the original vision (pont IA ↔ logiciels sans API) but runs the
entire pipeline on the user's computer. The pitch for a DSI is one sentence:
**aucune donnée ne quitte le poste.**

## Architecture

```
┌──────────────┐  stdio (JSON-RPC / MCP)   ┌───────────────────┐
│ Claude       │ ────────────────────────▶ │ elys-mcp-bridge   │
│ Desktop      │ ◀──────────────────────── │ (thin shim)       │
└──────────────┘                           └─────────┬─────────┘
                                                      │ loopback IPC
                                                      │ 127.0.0.1 (NDJSON)
                                                      ▼
┌──────────────┐  Native Messaging        ┌───────────────────┐
│ Chrome       │ ◀───── (len-prefixed) ──▶ │ elys-nm-host      │
│ extension    │                           │ (thin shim)       │
│  • content   │                           └─────────┬─────────┘
│    script    │                                     │ loopback IPC
│  • service   │                                     ▼
│    worker    │                           ┌───────────────────┐
└──────┬───────┘                           │ elys-brain (Tauri)│
       │ reads pruned a11y tree            │  • IPC server     │
       │ injects clicks/typing             │  • orchestrator   │
       ▼                                   │  • on-device SLM  │
   the live page                           └───────────────────┘
```

Two AI/OS integration points each get their **own stdio process** (Claude
spawns the MCP server; Chrome spawns the native-messaging host), so the
persistent **brain** is a third process they both reach over a loopback-only
IPC bus. The brain is the single source of truth for page state and runs the
SLM that turns intent into clicks.

### Flow of one `act` call
1. Claude calls the `act` tool with `"ouvre les factures fournisseurs"`.
2. `elys-mcp-bridge` forwards it to the brain over loopback.
3. Brain asks the extension (via `elys-nm-host`) for a fresh **pruned**
   accessibility snapshot — raw DOM never leaves the page.
4. The **on-device SLM** maps instruction + snapshot → a plan of `Action`s.
5. Brain sends each action to the extension, which injects the click/typing.
6. Brain returns the outcome to Claude.

## Crates

| Crate | Role | Builds headless? |
|---|---|---|
| `elys-core` | Shared wire types: DOM, actions, MCP, IPC, **SLM trait** | ✅ |
| `elys-orchestrator` | Tauri-free brain core: IPC server + state machine + SLM wiring | ✅ |
| `elys-mcp-bridge` | stdio MCP server spawned by Claude Desktop | ✅ |
| `elys-nm-host` | Native-messaging host spawned by Chrome | ✅ |
| `elys-brain` | Tauri desktop app (status window) wrapping the orchestrator | ❌ needs webkit2gtk |
| `elys-eval` | Offline DOM-dump pruning + SLM planning harness (`prune` feature) | ✅ |
| `extension/` | Chrome MV3 capteur/effecteur (JS) | n/a |

## Eval harness (working HYPOTHESIS #1)

`elys-eval` replays a captured DOM dump through the **same pruning semantics**
as `content.js` (mirrored in Rust behind `elys-core`'s `prune` feature) and then
the SLM, headlessly:

```bash
# replay a dump, print the pruned tree + stats + timing:
cargo run -p elys-eval -- tests/fixtures/pennylane_dom_dump.html "clique sur créer le client"

# the regression suite (extracts the real form, drops hidden decoys, <100ms):
cargo test -p elys-eval
```

### Capturing real DOM in the field
The Chrome extension popup has a **"Dump DOM"** button. On a connected SaaS page
it captures the *raw* (un-pruned) HTML, masks obvious sensitive numbers (credit
cards, SIREN/SIRET, IBAN, phone/long digit runs → `***`), and downloads
`elys-dump-<host>-<timestamp>.html`. Feed that file straight to `elys-eval` — no
manual editing. This is how we go hunting for the real chaos (no `aria-label`,
deep React trees) that the heuristic SLM will struggle with.

`tests/fixtures/pennylane_dom_dump.html` is a deliberately noisy SaaS page
(div soup, illegible Tailwind classes, a `display:none` decoy modal with a
destructive button, a `hidden` import form) with a real "Créer un client" form
buried in the middle. The suite asserts the pruner extracts the form, drops the
decoys, keeps the tree small (<60 nodes), and the heuristic SLM locates the
right fields — all in <100ms (currently ~4ms). Drop a real captured DOM here to
measure the gap a 2B SLM must close.

## ⚠️ HYPOTHESIS #1 TO KILL

The riskiest bet is **not** Tauri or MCP. It is:

> A ~2B SLM, on a client CPU, can turn a **real, noisy, dynamic** DOM snapshot
> into a **reliable** JSON action plan in <2s.

This is trivially true on simple pages and **breaks on heavy SaaS** like
Pennylane/Silae. Validate it early with a captured real DOM dump — not at the
end of the build. The seam lives at `elys_core::slm::Slm`. The scaffold ships
`HeuristicSlm` (deterministic, no model) so the whole pipeline runs today and
serves as the baseline any real SLM must beat.

## Build & run (dev machine)

Prereqs: Rust ≥ 1.94, Node ≥ 20, and the Tauri system deps
(<https://tauri.app/start/prerequisites/> — on Linux: `webkit2gtk-4.1`,
`libsoup-3.0`, etc.).

```bash
# 1. Headless core (works anywhere, no system deps):
cargo test                      # core + orchestrator + shims

# 2. The two shims (release):
cargo build -p elys-mcp-bridge -p elys-nm-host --release

# 3. The brain (needs Tauri prereqs):
cargo build -p elys-brain --release
#   uncomment elys-brain in the workspace members first, or build by path.
```

### Wire it to Claude Desktop
Add to `claude_desktop_config.json` → `mcpServers`:
```json
{
  "mcpServers": {
    "elys": { "command": "/absolute/path/to/target/release/elys-mcp-bridge" }
  }
}
```

### Load the Chrome extension
1. `chrome://extensions` → Developer mode → Load unpacked → `elys-edge/extension`.
2. Copy the generated **extension id**.
3. Register the native host:
   ```bash
   cargo build -p elys-nm-host --release
   ./scripts/install-native-host.sh <EXTENSION_ID>
   ```
4. Restart Chrome. Launch the brain (`elys-brain`). Open Pennylane.

## Security model

- **Loopback only.** The IPC bus binds `127.0.0.1`; nothing opens a network port.
- **No raw DOM off-page.** Only the pruned accessibility view crosses the
  boundary, and only to the local brain.
- **No stored credentials.** ELYS drives the session the user is already logged
  into; it captures nothing.
- **Same-origin navigation guard** in the content script.

## Status

- ✅ Headless core compiles, 6 unit tests pass (`cargo test`).
- ✅ MCP server answers `initialize` / `tools/list` locally; `tools/call`
  routes to the brain.
- ✅ End-to-end orchestration logic (snapshot → plan → execute) implemented and
  unit-tested with the heuristic SLM.
- ✅ SLM prompt layer done (`elys-core::prompt`): token-thrift DOM rendering,
  strict pure-JSON system prompt, and a defensive parser that validates every
  `element_id` against the snapshot (rejects hallucinated targets). 10 unit tests.
- 🟡 `elys-brain` Tauri shell builds on a machine with webkit2gtk (not in CI).
- ✅ `slm-llama` feature: full `llama-cpp-2` (v0.1.146) wiring — model load,
  ChatML prompt, **GBNF-constrained decoding**, generation loop. Compiles
  cleanly against the real binding. Constrained generation against an actual
  GGUF is the only step not exercised in CI (no 2GB model in the sandbox).
- ✅ GBNF grammar (`elys-core::prompt`): static form + `grammar_for_snapshot`,
  which closes `element_id` to the exact ids on the page — the model is
  *algorithmically* unable to name a non-existent target.

### Running with a real model
```bash
# 1. grab a small instruct GGUF, e.g. Qwen-2.5-1.5B-Instruct (Q4_K_M)
# 2. point ELYS at it and build the brain with the feature:
ELYS_SLM_MODEL=/path/to/Qwen2.5-1.5B-Instruct-Q4_K_M.gguf \
  cargo run -p elys-brain --features slm-llama --release
# optional GPU offload: ELYS_SLM_GPU_LAYERS=999
```
If the path is missing the brain panics with a clear download hint.
- ❌ Tauri status UI is a static placeholder (no live tab/audit feed yet).
- ❌ Connector catalogue hard-coded to the launch wedge (Pennylane/Cegid/Silae).
