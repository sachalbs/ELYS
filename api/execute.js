// ELYS · POST /api/execute
//
// The real thing. Bring an OpenAI key AND a Browserbase key (free tier OK).
//
// Flow:
//   1. open a Browserbase session
//   2. navigate to the URL
//   3. inject the ELYS pruner into the live page; it marks every actionable
//      node with data-elys-ref="rN" and returns the pruned tree
//   4. compile the snapshot-locked GBNF, prompt OpenAI in JSON mode
//   5. parse + validate against the snapshot (hallucinated ids never reach Chrome)
//   6. click / type via the data-elys-ref selector — guaranteed correct target
//   7. re-prune the page, screenshot, sign the audit triple, return everything
//
// The action runs against a REAL Chrome in a REAL session. The same ELYS core
// (validate.py / grammar.py / audit.py) gates and signs it. One step per call
// keeps us under the Vercel timeout budget; chain N calls for a workflow.

import puppeteer from "puppeteer-core";
import {
  PROVIDERS, SYSTEM_PROMPT, callLlm, flatten, grammarForSnapshot, isActionable,
  parseModelOutput, renderPage, resolveProviderModel, signAudit, snapshotHash,
  userPrompt,
} from "./_elys.js";
const NAV_TIMEOUT_MS = 12_000;
const SETTLE_MS = 800;

// Vercel: give ourselves room for the full plan + execute roundtrip.
export const config = { maxDuration: 60 };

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

  // Secrets resolution order: explicit body field > matching env var. Setting
  // env vars on Vercel removes the need to send keys in every request body.
  const env = process.env;
  const {
    url, goal, provider: rawProvider, llm_key, openai_key,
    browserbase_key, browserbase_project, model,
  } = body;
  const provider = (rawProvider || (env.MISTRAL_API_KEY ? "mistral" : "openai")).toLowerCase();
  const envKeyFor = (p) => p === "mistral"
    ? (env.MISTRAL_API_KEY || env.MISTRAL_KEY)
    : (env.OPENAI_API_KEY || env.OPENAI_KEY);
  const key = llm_key || openai_key || envKeyFor(provider);
  const bbKey = browserbase_key || env.BROWSERBASE_API_KEY || env.BROWSERBASE_KEY;
  const bbProject = browserbase_project || env.BROWSERBASE_PROJECT_ID || env.BROWSERBASE_PROJECT;

  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: "url must be http(s)" });
  if (!goal) return res.status(400).json({ error: "goal required" });
  if (!PROVIDERS[provider]) return res.status(400).json({ error: `provider must be one of: ${Object.keys(PROVIDERS).join(", ")}` });
  if (!key) return res.status(400).json({ error: `llm_key missing — pass it in the body or set ${provider === "mistral" ? "MISTRAL_API_KEY" : "OPENAI_API_KEY"} on Vercel.` });
  if (!bbKey || !bbProject) return res.status(400).json({ error: "browserbase missing — pass browserbase_key+project in the body or set BROWSERBASE_API_KEY+BROWSERBASE_PROJECT_ID on Vercel." });
  const resolved = resolveProviderModel(provider, model);

  let session = null;
  let browser = null;
  const phases = {};
  const tick = (label, start) => { phases[label] = Date.now() - start; };

  try {
    // 1) Browserbase session
    const ts1 = Date.now();
    session = await createSession(bbKey, bbProject);
    tick("session", ts1);

    // 2) connect
    const ts2 = Date.now();
    browser = await puppeteer.connect({ browserWSEndpoint: session.connectUrl });
    const pages = await browser.pages();
    const page = pages[0] || await browser.newPage();
    tick("connect", ts2);

    // 3) navigate
    const ts3 = Date.now();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    tick("navigate", ts3);

    // 4) snapshot (in-page pruning, marks data-elys-ref attrs)
    //    page.evaluate(string, arg) evaluates the string as an expression and
    //    drops args — wrap the function in an IIFE with the arg baked in so
    //    it actually runs.
    const ts4 = Date.now();
    const snap = await page.evaluate(`(${IN_PAGE_PRUNER})(${JSON.stringify(url)})`);
    if (!snap || !snap.root) throw new Error("in-page pruner returned no snapshot");
    tick("snapshot_before", ts4);

    const stats = { total: countNodes(snap.root), actionable: flatten(snap.root).filter(n => isActionable(n.role)).length };
    if (stats.actionable === 0) {
      return res.status(422).json({
        error: "no actionable elements detected after rendering",
        hint: "the page rendered but exposed no interactive controls in the accessibility tree",
        snapshot: { stats, url, title: snap.title },
      });
    }

    // 5) plan
    const ts5 = Date.now();
    const grammar = grammarForSnapshot(snap);
    const raw = await callLlm({
      provider: resolved.provider, model: resolved.model, key,
      system: SYSTEM_PROMPT, user: userPrompt(goal, snap),
    });
    tick("plan", ts5);

    // 6) validate (snapshot-bound)
    let action, parseError = null;
    try { action = parseModelOutput(raw, snap); }
    catch (e) { parseError = { type: e.name || "Error", message: e.message }; }

    const beforeHash = snapshotHash(snap);

    // 7) execute (only if validated)
    let executed = false, execError = null, afterHash = null, snapAfter = null;
    if (action && action.kind !== "done" && !parseError) {
      const ts7 = Date.now();
      try {
        const sel = `[data-elys-ref="${cssEscape(action.ref_id)}"]`;
        if (action.kind === "click") {
          await page.click(sel, { delay: 30 });
        } else if (action.kind === "type") {
          await page.focus(sel);
          await page.type(sel, action.text, { delay: 20 });
        }
        await wait(SETTLE_MS);
        executed = true;
        snapAfter = await page.evaluate(`(${IN_PAGE_PRUNER})(${JSON.stringify(page.url())})`);
        if (snapAfter && snapAfter.root) afterHash = snapshotHash(snapAfter);
      } catch (e) {
        execError = e.message;
      }
      tick("execute", ts7);
    }

    // 8) sign + screenshot
    const ts9 = Date.now();
    const screenshot = await page.screenshot({ type: "png", encoding: "base64", fullPage: false });
    tick("screenshot", ts9);

    const audit = action && {
      ts: new Date().toISOString(), intent: goal, action,
      snapshot_before_hash: beforeHash, snapshot_after_hash: afterHash,
    };
    const signature = audit ? signAudit(audit) : null;

    return res.status(200).json({
      ok: !parseError && !execError,
      url, goal, provider: resolved.provider, model: resolved.model,
      timings_ms: { total: Date.now() - t0, ...phases },
      session: { id: session.id, replay_url: session.replayUrl || null },
      snapshot: {
        title: snap.title, stats,
        elements_preview: renderPage(snap).split("\n").slice(0, 30).join("\n"),
      },
      grammar_excerpt: grammar.split("\n").slice(0, 6).join("\n") + "\n…",
      raw_model_output: raw,
      action, parse_error: parseError,
      executed, exec_error: execError,
      audit, audit_signature: signature,
      screenshot_png_base64: screenshot,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e), phases });
  } finally {
    try { if (browser) await browser.disconnect(); } catch {}
    try { if (session?.id) await endSession(bbKey, session.id); } catch {}
  }
}

// ── Browserbase REST helpers ────────────────────────────────────────────

async function createSession(apiKey, projectId) {
  const r = await fetch("https://api.browserbase.com/v1/sessions", {
    method: "POST",
    headers: { "x-bb-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ projectId }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`Browserbase: ${data?.message || `HTTP ${r.status}`}`);
  return {
    id: data.id,
    connectUrl: data.connectUrl,
    replayUrl: data.replayUrl || data.replayURL || null,
  };
}

async function endSession(apiKey, sessionId) {
  await fetch(`https://api.browserbase.com/v1/sessions/${sessionId}`, {
    method: "POST",
    headers: { "x-bb-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "REQUEST_RELEASE" }),
  });
}

function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

function countNodes(node) {
  let n = 1;
  for (const c of node.children || []) n += countNodes(c);
  return n;
}

function cssEscape(s) { return String(s).replace(/[\\"']/g, "\\$&"); }

// ── In-page pruner (runs inside the remote Chrome) ──────────────────────
//
// Same semantics as elys-core::prune + elys-core::dom. Marks every kept node
// with data-elys-ref="rN" so the executor can target it by attribute selector
// — no XPath, no flaky fuzzy match.

const IN_PAGE_PRUNER = /* js */`(url) => {
  const INTERACTIVE = new Set(["button","link","textbox","searchbox","combobox","checkbox","radio","menuitem","tab","option","switch"]);
  const SKIP = new Set(["SCRIPT","STYLE","SVG","PATH","NOSCRIPT","TEMPLATE"]);

  function isHidden(el){
    const cs = window.getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return true;
    if (el.hasAttribute("hidden")) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if ((el.className||"").toString().split(/\\s+/).includes("hidden")) return true;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return true;
    return false;
  }
  function roleOf(el){
    const r = el.getAttribute("role"); if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t==="a") return el.href ? "link" : "generic";
    if (t==="button") return "button";
    if (t==="select") return "combobox";
    if (t==="textarea") return "textbox";
    if (t==="input"){
      const k = (el.getAttribute("type")||"text").toLowerCase();
      return ({checkbox:"checkbox",radio:"radio",search:"searchbox",button:"button",submit:"button",reset:"button",hidden:"generic"})[k] || "textbox";
    }
    if (/^h[1-6]$/.test(t)) return "heading";
    if (t==="nav") return "navigation";
    if (t==="option") return "option";
    return "generic";
  }
  function accName(el){
    const aria = el.getAttribute("aria-label"); if (aria) return aria.trim();
    if (["INPUT","TEXTAREA","SELECT"].includes(el.tagName)){
      const ph = el.getAttribute("placeholder"); if (ph) return ph.trim();
      if (el.tagName === "INPUT" && el.value) return String(el.value).trim();
      return "";
    }
    return (el.textContent||"").trim().replace(/\\s+/g," ").slice(0,120);
  }

  // Clean leftover marks from a previous snapshot.
  document.querySelectorAll("[data-elys-ref]").forEach(n => n.removeAttribute("data-elys-ref"));

  let counter = 0;
  function build(el, depth){
    if (depth > 60 || !el || el.nodeType !== 1) return null;
    if (SKIP.has(el.tagName)) return null;
    if (isHidden(el)) return null;
    const role = roleOf(el);
    const interactive = INTERACTIVE.has(role);
    const name = accName(el);
    const children = [];
    for (const c of el.children) {
      const node = build(c, depth+1);
      if (node) children.push(node);
    }
    const informative = interactive || role === "heading" || (children.length === 0 && !!name && name.length < 120);
    if (!informative && children.length === 0) return null;
    if (!informative && children.length === 1) return children[0];
    counter++;
    const ref_id = "r" + counter;
    if (interactive) el.setAttribute("data-elys-ref", ref_id);
    const storeName = !!name && (interactive || children.length === 0);
    return { ref_id, role, name: storeName ? name : null, children };
  }
  const root = build(document.body, 0) || { ref_id:"r0", role:"main", name:null, children:[] };
  return { tab_id: 0, url, title: document.title || "", snapshot_id: 1, root };
}`;
