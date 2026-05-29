// ELYS · POST /api/mcp
//
// Universal MCP gateway. Speaks the Model Context Protocol over HTTP so an
// AI client (Claude Desktop, Cursor, ...) can paste ONE url in its config and
// instantly gain the ability to drive any website.
//
// ELYS exposes 5 generic, site-agnostic tools — start_session, read_page,
// click, type, navigate, screenshot, end_session. The model picks what to do.
// ELYS is the plumbing: Browserbase session, in-page pruner, action executor.
//
// Wire it up in Claude Desktop's claude_desktop_config.json:
//   {
//     "mcpServers": {
//       "elys": {
//         "type": "http",
//         "url": "https://<your-vercel>.vercel.app/api/mcp"
//       }
//     }
//   }

import puppeteer from "puppeteer-core";
import { flatten, isActionable, renderPage } from "./_elys.js";

export const config = { maxDuration: 60 };

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "elys", version: "0.1.0" };

// ── HTTP entrypoint: JSON-RPC 2.0 over POST ─────────────────────────────

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Mcp-Session-Id");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") {
    return res.status(405).json(rpcError(null, -32000, "POST only"));
  }

  let payload;
  try { payload = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
  catch { return res.status(400).json(rpcError(null, -32700, "parse error")); }

  const { jsonrpc, id, method, params } = payload || {};
  if (jsonrpc !== "2.0" || !method) {
    return res.status(400).json(rpcError(id ?? null, -32600, "invalid request"));
  }

  try {
    const result = await dispatch(method, params || {});
    // Notifications (no id) get no response body.
    if (id === undefined || id === null) return res.status(204).end();
    return res.status(200).json({ jsonrpc: "2.0", id, result });
  } catch (e) {
    return res.status(200).json(rpcError(id ?? null, e.code || -32000, e.message || String(e)));
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// ── Dispatch ─────────────────────────────────────────────────────────────

async function dispatch(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };
    case "notifications/initialized":
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOL_SCHEMAS };
    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments || {};
      const handler = TOOL_HANDLERS[name];
      if (!handler) throw withCode(-32601, `unknown tool: ${name}`);
      const out = await handler(args);
      return { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }] };
    }
    default:
      throw withCode(-32601, `unknown method: ${method}`);
  }
}

function withCode(code, message) { const e = new Error(message); e.code = code; return e; }

// ── Tool catalogue advertised to the AI client ──────────────────────────

const TOOL_SCHEMAS = [
  {
    name: "start_session",
    description: "Open a fresh cloud browser session and navigate to a URL. Returns a session_id you must pass to every other tool until end_session. If the site needs a human login, the live_url it returns shows the page to the human user for interactive sign-in.",
    inputSchema: {
      type: "object", required: ["url"],
      properties: { url: { type: "string", description: "The URL to open." } },
    },
  },
  {
    name: "read_page",
    description: "Get a pruned accessibility tree of the current page. Returns a compact list of actionable elements with stable ref ids. Always call this before click or type so you target real elements.",
    inputSchema: {
      type: "object", required: ["session_id"],
      properties: { session_id: { type: "string" } },
    },
  },
  {
    name: "click",
    description: "Click an element by its ref id. Get ref ids from read_page. After clicking, the page usually changes — call read_page again before the next action.",
    inputSchema: {
      type: "object", required: ["session_id", "element_id"],
      properties: {
        session_id: { type: "string" },
        element_id: { type: "string", description: "A ref id from read_page (e.g. r7)." },
      },
    },
  },
  {
    name: "type_text",
    description: "Type text into an input/textarea by its ref id. Get ref ids from read_page.",
    inputSchema: {
      type: "object", required: ["session_id", "element_id", "text"],
      properties: {
        session_id: { type: "string" },
        element_id: { type: "string" },
        text: { type: "string" },
      },
    },
  },
  {
    name: "navigate",
    description: "Navigate the open session to a new URL.",
    inputSchema: {
      type: "object", required: ["session_id", "url"],
      properties: { session_id: { type: "string" }, url: { type: "string" } },
    },
  },
  {
    name: "screenshot",
    description: "Take a PNG screenshot of the current page. Returns a base64 data URL.",
    inputSchema: {
      type: "object", required: ["session_id"],
      properties: { session_id: { type: "string" } },
    },
  },
  {
    name: "end_session",
    description: "Close the cloud browser session. Always call this when the task is done.",
    inputSchema: {
      type: "object", required: ["session_id"],
      properties: { session_id: { type: "string" } },
    },
  },
];

// ── Tool implementations ─────────────────────────────────────────────────

const TOOL_HANDLERS = {
  start_session: async ({ url }) => {
    if (!url || !/^https?:\/\//i.test(url)) throw withCode(-32602, "url must be http(s)");
    const { bbKey, bbProject } = bbEnv();
    const session = await createSession(bbKey, bbProject);
    await withPage(bbKey, session.id, async (page) => {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    });
    return {
      session_id: session.id,
      live_url: session.replayUrl || null,
      message: "session open. If a human login is required, open live_url in a browser.",
    };
  },

  read_page: async ({ session_id }) => {
    const { bbKey } = bbEnv();
    return await withPage(bbKey, session_id, async (page) => {
      const url = page.url();
      const snap = await page.evaluate(`(${IN_PAGE_PRUNER})(${JSON.stringify(url)})`);
      if (!snap?.root) throw withCode(-32000, "in-page pruner returned no snapshot");
      const stats = { total: countNodes(snap.root), actionable: flatten(snap.root).filter(n => isActionable(n.role)).length };
      return {
        url, title: snap.title, stats,
        elements: renderPage(snap),
      };
    });
  },

  click: async ({ session_id, element_id }) => {
    const { bbKey } = bbEnv();
    return await withPage(bbKey, session_id, async (page) => {
      const sel = `[data-elys-ref="${cssEscape(element_id)}"]`;
      await page.click(sel, { delay: 30 });
      await new Promise(r => setTimeout(r, 600));
      return { ok: true, clicked: element_id, current_url: page.url() };
    });
  },

  type_text: async ({ session_id, element_id, text }) => {
    const { bbKey } = bbEnv();
    return await withPage(bbKey, session_id, async (page) => {
      const sel = `[data-elys-ref="${cssEscape(element_id)}"]`;
      await page.focus(sel);
      await page.type(sel, text, { delay: 20 });
      return { ok: true, typed_into: element_id, text_length: text.length };
    });
  },

  navigate: async ({ session_id, url }) => {
    if (!url || !/^https?:\/\//i.test(url)) throw withCode(-32602, "url must be http(s)");
    const { bbKey } = bbEnv();
    return await withPage(bbKey, session_id, async (page) => {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
      return { ok: true, current_url: page.url() };
    });
  },

  screenshot: async ({ session_id }) => {
    const { bbKey } = bbEnv();
    return await withPage(bbKey, session_id, async (page) => {
      const b64 = await page.screenshot({ type: "png", encoding: "base64", fullPage: false });
      return { png_data_url: `data:image/png;base64,${b64}` };
    });
  },

  end_session: async ({ session_id }) => {
    const { bbKey } = bbEnv();
    await endSession(bbKey, session_id);
    return { ok: true, ended: session_id };
  },
};

// ── Browserbase helpers ─────────────────────────────────────────────────

function bbEnv() {
  const env = process.env;
  const bbKey = env.BROWSERBASE_API_KEY || env.BROWSERBASE_KEY;
  const bbProject = env.BROWSERBASE_PROJECT_ID || env.BROWSERBASE_PROJECT;
  if (!bbKey || !bbProject) throw withCode(-32000, "set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID on Vercel");
  return { bbKey, bbProject };
}

// Each tool call spins up a puppeteer connection to the named Browserbase
// session, runs its work, then disconnects. Browserbase keeps the session
// alive between calls so state (cookies, navigation) persists for the AI.
async function withPage(bbKey, sessionId, fn) {
  if (!sessionId) throw withCode(-32602, "session_id required");
  const wsUrl = `wss://connect.browserbase.com?apiKey=${encodeURIComponent(bbKey)}&sessionId=${encodeURIComponent(sessionId)}`;
  const browser = await puppeteer.connect({ browserWSEndpoint: wsUrl });
  try {
    const pages = await browser.pages();
    const page = pages[0] || await browser.newPage();
    return await fn(page);
  } finally {
    try { await browser.disconnect(); } catch {}
  }
}

async function createSession(apiKey, projectId) {
  const r = await fetch("https://api.browserbase.com/v1/sessions", {
    method: "POST",
    headers: { "x-bb-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ projectId }),
  });
  const data = await r.json();
  if (!r.ok) throw withCode(-32000, `Browserbase: ${data?.message || `HTTP ${r.status}`}`);
  return { id: data.id, connectUrl: data.connectUrl, replayUrl: data.replayUrl || null };
}

async function endSession(apiKey, sessionId) {
  await fetch(`https://api.browserbase.com/v1/sessions/${sessionId}`, {
    method: "POST",
    headers: { "x-bb-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "REQUEST_RELEASE" }),
  });
}

function countNodes(node) { let n = 1; for (const c of node.children || []) n += countNodes(c); return n; }
function cssEscape(s) { return String(s).replace(/[\\"']/g, "\\$&"); }

// ── In-page pruner (runs inside Chrome) ──────────────────────────────────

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
