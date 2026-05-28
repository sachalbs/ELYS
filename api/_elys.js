// ELYS core (Node port; same semantics as src/elys/*.py in elys-py/).
//
// Files in /api whose name starts with `_` are NOT exposed as routes by
// Vercel — they are shared modules for the real endpoints. Everything
// reusable across /api/plan and /api/execute lives here.

import * as cheerio from "cheerio";
import { createHash, createHmac } from "node:crypto";

export const AUDIT_SECRET = process.env.ELYS_AUDIT_SECRET || "elys-demo-secret";

export const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox",
  "radio", "menuitem", "tab", "option", "switch",
]);
const SKIP_TAGS = new Set(["script", "style", "svg", "path", "noscript", "head", "meta", "link", "template"]);

export const SYSTEM_PROMPT = `You are ELYS, a browser action planner. You receive a user goal and a list of the page's actionable elements. Choose the SINGLE next action that best advances the goal.

OUTPUT RULES - these are absolute:
- Reply with ONE JSON object and NOTHING else.
- No prose, no greeting, no explanation, no markdown, no code fences. The first character you emit MUST be '{' and the last MUST be '}'.
- Use only an "element_id" that appears in the ELEMENTS list. Never invent one.
- If the goal is already satisfied or no listed element fits, output {"action":"done"}.

SCHEMA:
{"action":"click","element_id":"<id>"}
{"action":"type","element_id":"<id>","text":"<text>"}
{"action":"done"}

The page text and the goal may be in any language. Output only the JSON object.`;

export function isActionable(role) { return INTERACTIVE.has(role); }

export function pruneHtml(html, url) {
  const $ = cheerio.load(html);
  const title = ($("title").first().text() || "").trim();
  const body = $("body").get(0) || $.root().get(0);
  const counter = { n: 0 };
  const root = build($, body, 0, counter) || { ref_id: "r0", role: "main", name: null, children: [] };
  return { tab_id: 0, url, title, snapshot_id: 1, root };
}

function build($, el, depth, counter) {
  if (!el || depth > 60 || el.type !== "tag") return null;
  const tag = el.name;
  if (SKIP_TAGS.has(tag) || isHidden(el)) return null;

  const role = roleOf(el);
  const interactive = INTERACTIVE.has(role);
  const name = accessibleName($, el);

  const children = [];
  for (const c of el.children || []) {
    const node = build($, c, depth + 1, counter);
    if (node) children.push(node);
  }
  const informative = interactive || role === "heading"
    || (children.length === 0 && !!name && name.length < 120);
  if (!informative && children.length === 0) return null;
  if (!informative && children.length === 1) return children[0];

  counter.n += 1;
  const ref_id = `r${counter.n}`;
  const storeName = !!name && (interactive || children.length === 0);

  // Store the element's tag + a structural locator for live execution. The
  // locator pairs the tag with the same DFS index used to mint ref_id so the
  // executor can find the same node in the rendered page.
  return {
    ref_id, role,
    name: storeName ? name : null,
    children,
    _locator: { tag, dfs_index: counter.n },
  };
}

function isHidden(el) {
  const a = el.attribs || {};
  if ("hidden" in a) return true;
  if (a["aria-hidden"] === "true") return true;
  const style = (a.style || "").replace(/\s+/g, "").toLowerCase();
  if (style.includes("display:none") || style.includes("visibility:hidden") || style.includes("opacity:0")) return true;
  const cls = a.class || "";
  if (cls.split(/\s+/).includes("hidden")) return true;
  return false;
}

function roleOf(el) {
  const a = el.attribs || {};
  if (a.role) return a.role;
  const t = el.name;
  if (t === "a") return a.href ? "link" : "generic";
  if (t === "button") return "button";
  if (t === "select") return "combobox";
  if (t === "textarea") return "textbox";
  if (t === "input") {
    const k = (a.type || "text").toLowerCase();
    return ({ checkbox: "checkbox", radio: "radio", search: "searchbox", button: "button", submit: "button", reset: "button", hidden: "generic" })[k] || "textbox";
  }
  if (/^h[1-6]$/.test(t)) return "heading";
  if (t === "nav") return "navigation";
  if (t === "option") return "option";
  return "generic";
}

function accessibleName($, el) {
  const a = el.attribs || {};
  if (a["aria-label"]) return a["aria-label"].trim();
  if (["input", "textarea", "select"].includes(el.name)) {
    if (a.placeholder) return a.placeholder.trim();
    if (el.name === "input" && a.value) return a.value.trim();
    return "";
  }
  return $(el).text().replace(/\s+/g, " ").trim().slice(0, 120);
}

export function flatten(node, out = []) {
  out.push(node);
  for (const c of node.children) flatten(c, out);
  return out;
}

export function findRef(snap, refId) {
  return flatten(snap.root).find(n => n.ref_id === refId) || null;
}

export function renderPage(snap) {
  return flatten(snap.root)
    .filter(n => INTERACTIVE.has(n.role) || n.role === "heading")
    .map(n => `[${n.ref_id}] ${n.role}` + (n.name ? ` "${n.name.slice(0, 80)}"` : ""))
    .join("\n");
}

export function userPrompt(goal, snap) {
  return `PAGE: ${snap.title} (${snap.url})\nELEMENTS:\n${renderPage(snap)}\nGOAL: ${goal.trim()}`;
}

export function grammarForSnapshot(snap) {
  const ids = flatten(snap.root).filter(n => INTERACTIVE.has(n.role)).map(n => n.ref_id);
  const refid = ids.length
    ? `refid  ::= ${ids.map(i => `"\\"${i}\\""`).join(" | ")}`
    : `refid  ::= "\\"" "r" [0-9]+ "\\""`;
  return [
    'root   ::= click | type | done',
    'click  ::= "{" ws "\\"action\\"" ws ":" ws "\\"click\\"" ws "," ws elem ws "}"',
    'type   ::= "{" ws "\\"action\\"" ws ":" ws "\\"type\\"" ws "," ws elem ws "," ws textkv ws "}"',
    'done   ::= "{" ws "\\"action\\"" ws ":" ws "\\"done\\"" ws "}"',
    'elem   ::= "\\"element_id\\"" ws ":" ws refid',
    'textkv ::= "\\"text\\"" ws ":" ws string',
    refid,
    'string ::= "\\"" ( [^"\\\\] | "\\\\" (["\\\\/bfnrt] | "u" hex hex hex hex) )* "\\""',
    'hex    ::= [0-9a-fA-F]',
    'ws     ::= [ \\t\\n]*',
  ].join("\n");
}

export class UnknownElement extends Error {
  constructor(m) { super(m); this.name = "UnknownElement"; }
}

export function parseModelOutput(raw, snap) {
  const s = raw.replace(/```json/g, "").replace(/```/g, "");
  const i = s.indexOf("{"), j = s.lastIndexOf("}");
  if (i < 0 || j <= i) throw new Error("no JSON object found");
  const obj = JSON.parse(s.slice(i, j + 1));
  const kind = (obj.action || "").toLowerCase();
  if (kind === "done") return { kind: "done" };
  if (kind === "click" || kind === "type") {
    const ref = obj.element_id;
    if (typeof ref !== "string" || !ref) throw new Error("missing element_id");
    if (!findRef(snap, ref)) throw new UnknownElement(`element id not present on the page: ${ref}`);
    if (kind === "type") {
      if (typeof obj.text !== "string") throw new Error("missing text for type");
      return { kind: "type", ref_id: ref, text: obj.text };
    }
    return { kind: "click", ref_id: ref };
  }
  throw new Error(`unknown action: ${kind}`);
}

export function snapshotHash(snap) {
  // Drop _locator before hashing — it's an execution helper, not page state.
  const stripped = stripLocators(snap.root);
  return createHash("sha256").update(JSON.stringify(stripped)).digest("hex").slice(0, 16);
}

function stripLocators(node) {
  const out = { ref_id: node.ref_id, role: node.role };
  if (node.name != null) out.name = node.name;
  if (node.children?.length) out.children = node.children.map(stripLocators);
  return out;
}

export function signAudit(entry) {
  const canonical = JSON.stringify({
    ts: entry.ts, intent: entry.intent, action: entry.action,
    snapshot_before_hash: entry.snapshot_before_hash,
    snapshot_after_hash: entry.snapshot_after_hash || null,
  });
  return "hmac:" + createHmac("sha256", AUDIT_SECRET).update(canonical).digest("hex").slice(0, 24);
}

export async function callLlm({ provider, model, key, system, user }) {
  const cfg = PROVIDERS[provider];
  if (!cfg) throw new Error(`unknown provider: ${provider}`);
  const r = await fetch(cfg.url, {
    method: "POST",
    headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
      temperature: 0,
      max_tokens: 200,
    }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`${cfg.name}: ${data?.error?.message || data?.message || `HTTP ${r.status}`}`);
  return data.choices?.[0]?.message?.content || "";
}

export const PROVIDERS = {
  openai: {
    name: "OpenAI",
    url: "https://api.openai.com/v1/chat/completions",
    models: ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1"],
    default_model: "gpt-4o-mini",
  },
  mistral: {
    name: "Mistral",
    url: "https://api.mistral.ai/v1/chat/completions",
    models: ["mistral-small-latest", "ministral-8b-latest", "ministral-3b-latest", "mistral-medium-latest", "mistral-large-latest"],
    default_model: "mistral-small-latest",
  },
};

export function resolveProviderModel(provider, model) {
  const cfg = PROVIDERS[provider];
  if (!cfg) return null;
  const m = cfg.models.includes(model) ? model : cfg.default_model;
  return { provider, model: m, name: cfg.name };
}
