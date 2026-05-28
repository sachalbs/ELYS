// ELYS · GET /api/selftest
//
// One URL you visit in your browser to know if the whole product works.
//
// Reads MISTRAL_API_KEY (or OPENAI_API_KEY), BROWSERBASE_API_KEY and
// BROWSERBASE_PROJECT_ID from the Vercel environment. Runs the full agent
// against a known stable target (the-internet.herokuapp.com/login) and
// returns a green/red diagnostic — no curl, no body to build, no secrets in
// requests.
//
// Usage:
//   https://<your-vercel>.vercel.app/api/selftest
//   https://<your-vercel>.vercel.app/api/selftest?url=...&goal=...
//   https://<your-vercel>.vercel.app/api/selftest?format=json

import puppeteer from "puppeteer-core";
import {
  PROVIDERS, SYSTEM_PROMPT, callLlm, grammarForSnapshot, isActionable,
  parseModelOutput, renderPage, resolveProviderModel, signAudit, snapshotHash,
  userPrompt, flatten,
} from "./_elys.js";

export const config = { maxDuration: 60 };

const DEFAULT_TARGET = "https://the-internet.herokuapp.com/login";
const DEFAULT_GOAL = "type tomsmith into the username field";

export default async function handler(req, res) {
  const env = process.env;
  const wantJson = req.query?.format === "json";

  const cfg = {
    url: req.query?.url || DEFAULT_TARGET,
    goal: req.query?.goal || DEFAULT_GOAL,
    provider: (req.query?.provider || (env.MISTRAL_API_KEY ? "mistral" : "openai")).toLowerCase(),
  };
  const key = cfg.provider === "mistral"
    ? (env.MISTRAL_API_KEY || env.MISTRAL_KEY)
    : (env.OPENAI_API_KEY || env.OPENAI_KEY);
  const bbKey = env.BROWSERBASE_API_KEY || env.BROWSERBASE_KEY;
  const bbProject = env.BROWSERBASE_PROJECT_ID || env.BROWSERBASE_PROJECT;

  const report = {
    target: cfg,
    config_check: {
      llm_provider: cfg.provider,
      llm_key_present: !!key,
      browserbase_key_present: !!bbKey,
      browserbase_project_present: !!bbProject,
    },
    steps: [],
    ok: false,
  };

  if (!PROVIDERS[cfg.provider]) {
    report.error = `unknown provider: ${cfg.provider}`;
    return respond(res, report, wantJson, 400);
  }
  if (!key || !bbKey || !bbProject) {
    report.error = "missing env vars — set them on Vercel: " + [
      !key && (cfg.provider === "mistral" ? "MISTRAL_API_KEY" : "OPENAI_API_KEY"),
      !bbKey && "BROWSERBASE_API_KEY",
      !bbProject && "BROWSERBASE_PROJECT_ID",
    ].filter(Boolean).join(", ");
    return respond(res, report, wantJson, 400);
  }

  const resolved = resolveProviderModel(cfg.provider, null);
  let session = null, browser = null;
  const t0 = Date.now();

  try {
    // ── 1. open Browserbase session ─────────────────────────────────────
    let t = Date.now();
    session = await createSession(bbKey, bbProject);
    report.steps.push(step("browserbase_session", true, Date.now() - t, { id: session.id }));

    // ── 2. connect puppeteer ────────────────────────────────────────────
    t = Date.now();
    browser = await puppeteer.connect({ browserWSEndpoint: session.connectUrl });
    const pages = await browser.pages();
    const page = pages[0] || await browser.newPage();
    report.steps.push(step("puppeteer_connect", true, Date.now() - t));

    // ── 3. navigate ─────────────────────────────────────────────────────
    t = Date.now();
    await page.goto(cfg.url, { waitUntil: "domcontentloaded", timeout: 15000 });
    report.steps.push(step("navigate", true, Date.now() - t, { final_url: page.url() }));

    // ── 4. in-page snapshot ────────────────────────────────────────────
    t = Date.now();
    const snap = await page.evaluate(`(${IN_PAGE_PRUNER})(${JSON.stringify(cfg.url)})`);
    if (!snap?.root) throw new Error("pruner returned no snapshot");
    const stats = { total: countNodes(snap.root), actionable: flatten(snap.root).filter(n => isActionable(n.role)).length };
    report.steps.push(step("snapshot_before", true, Date.now() - t, stats));
    if (stats.actionable === 0) throw new Error("no actionable elements after rendering");

    // ── 5. plan with the LLM under the snapshot-locked grammar ─────────
    t = Date.now();
    const grammar = grammarForSnapshot(snap);
    const raw = await callLlm({
      provider: resolved.provider, model: resolved.model, key,
      system: SYSTEM_PROMPT, user: userPrompt(cfg.goal, snap),
    });
    report.steps.push(step("llm_plan", true, Date.now() - t, {
      model: `${resolved.provider}/${resolved.model}`,
      raw_output: raw.slice(0, 200),
    }));

    // ── 6. validate against the snapshot ───────────────────────────────
    t = Date.now();
    let action;
    try { action = parseModelOutput(raw, snap); }
    catch (e) {
      report.steps.push(step("validate", false, Date.now() - t, { error: e.message }));
      throw e;
    }
    report.steps.push(step("validate", true, Date.now() - t, { action }));

    // ── 7. execute the validated action ────────────────────────────────
    let afterHash = null;
    if (action.kind !== "done") {
      t = Date.now();
      const sel = `[data-elys-ref="${action.ref_id}"]`;
      if (action.kind === "click") await page.click(sel, { delay: 30 });
      else if (action.kind === "type") { await page.focus(sel); await page.type(sel, action.text, { delay: 20 }); }
      await new Promise(r => setTimeout(r, 600));
      const snapAfter = await page.evaluate(`(${IN_PAGE_PRUNER})(${JSON.stringify(page.url())})`);
      if (snapAfter?.root) afterHash = snapshotHash(snapAfter);
      report.steps.push(step("execute", true, Date.now() - t, { kind: action.kind, ref_id: action.ref_id }));
    } else {
      report.steps.push(step("execute", true, 0, { skipped: "action was done" }));
    }

    // ── 8. sign + screenshot ───────────────────────────────────────────
    t = Date.now();
    const audit = {
      ts: new Date().toISOString(), intent: cfg.goal, action,
      snapshot_before_hash: snapshotHash(snap), snapshot_after_hash: afterHash,
    };
    const signature = signAudit(audit);
    const screenshot = await page.screenshot({ type: "png", encoding: "base64", fullPage: false });
    report.steps.push(step("audit_sign", true, Date.now() - t, { signature, audit }));

    report.ok = true;
    report.total_ms = Date.now() - t0;
    report.screenshot_png_base64 = screenshot;
  } catch (e) {
    report.error = e.message || String(e);
  } finally {
    try { if (browser) await browser.disconnect(); } catch {}
    try { if (session?.id) await endSession(bbKey, session.id); } catch {}
  }

  return respond(res, report, wantJson, report.ok ? 200 : 500);
}

function step(name, ok, ms, info) {
  const s = { name, ok, ms };
  if (info) s.info = info;
  return s;
}

function respond(res, report, wantJson, status) {
  res.status(status);
  if (wantJson) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    return res.send(JSON.stringify(report, null, 2));
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(renderHtml(report));
}

function renderHtml(r) {
  const verdict = r.ok ? "🟢 PASS" : (r.error ? "🔴 FAIL" : "🟡 PARTIAL");
  const screenshot = r.screenshot_png_base64
    ? `<img src="data:image/png;base64,${r.screenshot_png_base64}" alt="final page" style="max-width:100%;border:1px solid #333"/>`
    : '<p style="color:#888">no screenshot</p>';
  const stepRows = (r.steps || []).map(s =>
    `<tr><td>${s.ok ? "✓" : "✗"}</td><td>${s.name}</td><td>${s.ms}ms</td><td><code>${escapeHtml(JSON.stringify(s.info || {}))}</code></td></tr>`
  ).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>ELYS selftest — ${verdict}</title>
  <style>
    body{font-family:ui-monospace,monospace;background:#0a0a0a;color:#e8e8e3;padding:24px;line-height:1.5}
    h1{font-family:system-ui,sans-serif;font-size:24px;margin:0 0 6px}
    .verdict{font-size:32px;font-weight:bold;margin-bottom:18px}
    .ok{color:#2f9e44} .fail{color:#ff5454}
    table{width:100%;border-collapse:collapse;margin:16px 0}
    th,td{padding:6px 10px;text-align:left;border-bottom:1px solid #222;font-size:13px;vertical-align:top}
    th{color:#888;font-weight:normal;font-size:11px;text-transform:uppercase}
    code{font-size:11px;color:#7ad6ff;word-break:break-all}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}
    @media(max-width:900px){.grid{grid-template-columns:1fr}}
    .err{background:#3a0e0e;padding:12px;border:1px solid #ff5454;border-radius:4px;color:#ffb3b3}
    .cfg{font-size:12px;color:#888;margin:0 0 18px}
  </style></head><body>
    <h1>ELYS self-test</h1>
    <p class="cfg">target: <code>${escapeHtml(r.target?.url||"")}</code> &middot; goal: <code>${escapeHtml(r.target?.goal||"")}</code> &middot; provider: <code>${escapeHtml(r.target?.provider||"")}</code></p>
    <div class="verdict ${r.ok ? "ok" : "fail"}">${verdict}${r.total_ms ? ` <span style="font-size:14px;color:#888">(${r.total_ms}ms)</span>` : ""}</div>
    ${r.error ? `<div class="err"><strong>error:</strong> ${escapeHtml(r.error)}</div>` : ""}
    <div class="grid">
      <div>
        <table><thead><tr><th></th><th>step</th><th>ms</th><th>info</th></tr></thead><tbody>${stepRows}</tbody></table>
        <p style="font-size:11px;color:#666">add <code>?format=json</code> to the URL for raw JSON.</p>
      </div>
      <div>
        <h3 style="font-family:system-ui;font-size:14px;color:#bbb">final page screenshot</h3>
        ${screenshot}
      </div>
    </div>
  </body></html>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"})[c]);
}

// ── Browserbase REST helpers (duplicated here so the file is self-contained) ─

async function createSession(apiKey, projectId) {
  const r = await fetch("https://api.browserbase.com/v1/sessions", {
    method: "POST",
    headers: { "x-bb-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ projectId }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`Browserbase: ${data?.message || `HTTP ${r.status}`}`);
  return { id: data.id, connectUrl: data.connectUrl };
}

async function endSession(apiKey, sessionId) {
  await fetch(`https://api.browserbase.com/v1/sessions/${sessionId}`, {
    method: "POST",
    headers: { "x-bb-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "REQUEST_RELEASE" }),
  });
}

function countNodes(node) {
  let n = 1;
  for (const c of node.children || []) n += countNodes(c);
  return n;
}

// In-page pruner (same logic as in /api/execute).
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
