// ELYS · POST /api/plan
//
// Bring-your-own-OpenAI-key. Fetches the URL, prunes the HTML, compiles the
// snapshot-locked grammar, calls GPT, validates the answer against the page,
// signs the audit triple. No execution — the page is never touched.
//
// For the version that actually clicks, see /api/execute.

import {
  PROVIDERS, SYSTEM_PROMPT, callLlm, flatten, grammarForSnapshot, isActionable,
  parseModelOutput, pruneHtml, renderPage, resolveProviderModel, signAudit,
  snapshotHash, userPrompt,
} from "./_elys.js";

const FETCH_TIMEOUT_MS = 8000;
const MAX_HTML_BYTES = 1_500_000;

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const t0 = Date.now();
  let body;
  try { body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
  catch { return res.status(400).json({ error: "invalid JSON body" }); }

  // Secrets resolution: explicit body > env. Set MISTRAL_API_KEY / OPENAI_API_KEY
  // on Vercel and you never have to pass llm_key in requests.
  const env = process.env;
  const { url, goal, provider: rawProvider, llm_key, openai_key, model } = body;
  const provider = (rawProvider || (env.MISTRAL_API_KEY ? "mistral" : "openai")).toLowerCase();
  const key = llm_key || openai_key || (provider === "mistral"
    ? (env.MISTRAL_API_KEY || env.MISTRAL_KEY)
    : (env.OPENAI_API_KEY || env.OPENAI_KEY));
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: "url must be http(s)" });
  if (!goal || typeof goal !== "string") return res.status(400).json({ error: "goal required" });
  if (!PROVIDERS[provider]) return res.status(400).json({ error: `provider must be one of: ${Object.keys(PROVIDERS).join(", ")}` });
  if (!key) return res.status(400).json({ error: `llm_key missing — pass it in the body or set ${provider === "mistral" ? "MISTRAL_API_KEY" : "OPENAI_API_KEY"} on Vercel.` });
  const resolved = resolveProviderModel(provider, model);

  try {
    const html = await fetchPage(url);
    const snap = pruneHtml(html, url);
    const flat = flatten(snap.root);
    const stats = { total: flat.length, actionable: flat.filter(n => isActionable(n.role)).length };

    if (stats.actionable === 0) {
      return res.status(422).json({
        error: "no actionable elements detected on this page",
        hint: "many SPAs render via JS; raw HTTP fetch only sees the SSR shell. Try a server-rendered page first, or use /api/execute (real headless browser).",
        snapshot: { stats, url, title: snap.title },
      });
    }

    const grammar = grammarForSnapshot(snap);
    const llmStart = Date.now();
    const raw = await callLlm({
      provider: resolved.provider, model: resolved.model, key,
      system: SYSTEM_PROMPT, user: userPrompt(goal, snap),
    });
    const llmMs = Date.now() - llmStart;

    let action, parseError = null;
    try { action = parseModelOutput(raw, snap); }
    catch (e) { parseError = { type: e.name || "Error", message: e.message }; }

    const beforeHash = snapshotHash(snap);
    const audit = action && {
      ts: new Date().toISOString(), intent: goal, action,
      snapshot_before_hash: beforeHash, snapshot_after_hash: null,
    };
    const signature = audit ? signAudit(audit) : null;

    return res.status(200).json({
      ok: !parseError,
      url, goal, provider: resolved.provider, model: resolved.model,
      timings_ms: { total: Date.now() - t0, llm: llmMs },
      snapshot: { title: snap.title, stats,
        elements_preview: renderPage(snap).split("\n").slice(0, 30).join("\n") },
      grammar_excerpt: grammar.split("\n").slice(0, 6).join("\n") + "\n…",
      raw_model_output: raw,
      action, parse_error: parseError,
      audit, audit_signature: signature,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e) });
  }
}

async function fetchPage(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; ELYSBot/0.1; +https://github.com/sachalbs/elys)",
        "Accept": "text/html,application/xhtml+xml",
      },
      signal: ctrl.signal, redirect: "follow",
    });
    if (!r.ok) throw new Error(`upstream returned ${r.status}`);
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("html") && !ct.includes("xml")) throw new Error(`unexpected content-type: ${ct}`);
    const reader = r.body.getReader();
    const chunks = []; let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_HTML_BYTES) { ctrl.abort(); throw new Error(`page exceeds ${MAX_HTML_BYTES} bytes`); }
      chunks.push(value);
    }
    return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
  } finally { clearTimeout(t); }
}
