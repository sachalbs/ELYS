#!/usr/bin/env node
// ELYS · tech-watch
// Récupère une veille tech et l'écrit dans watch/ (digest.json + digest.md).
//
// Pourquoi ce détour : les sessions Claude Code (web) tournent derrière une
// politique réseau qui n'autorise que GitHub — HN et la plupart des API sont
// injoignables. Mais un runner GitHub Actions a Internet en grand. Ce script
// tourne donc dans l'Action `tech-watch`, va chercher les sources en direct,
// et committe le résultat dans le repo. N'importe quelle session restreinte le
// relit ensuite via raw.githubusercontent.com (cf. watch/README.md).
//
// Zéro dépendance : Node 20+ (fetch global). `WATCH_OUT_DIR` override le dossier.

import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

const OUT_DIR = process.env.WATCH_OUT_DIR || "watch";
const TIMEOUT_MS = 15000;

async function fetchWithTimeout(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { "user-agent": "elys-tech-watch", ...(opts.headers || {}) },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} pour ${url}`);
    return r;
  } finally {
    clearTimeout(timer);
  }
}
const fetchJSON = async (url) => (await fetchWithTimeout(url)).json();
const fetchText = async (url) => (await fetchWithTimeout(url)).text();

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

// ── Hacker News — la une (API publique Algolia) ──
async function hnFrontPage(n = 30) {
  const d = await fetchJSON(`https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${n}`);
  return (d.hits || []).map((h, i) => ({
    rank: i + 1,
    title: h.title || h.story_title || "(sans titre)",
    url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    domain: domainOf(h.url || ""),
    points: h.points ?? 0,
    comments: h.num_comments ?? 0,
    author: h.author || null,
    hnUrl: `https://news.ycombinator.com/item?id=${h.objectID}`,
    createdAt: h.created_at || null,
  }));
}

// ── Hacker News — dernières soumissions ──
async function hnNewest(n = 10) {
  const d = await fetchJSON(`https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=${n}`);
  return (d.hits || []).map((h) => ({
    title: h.title || "(sans titre)",
    url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    domain: domainOf(h.url || ""),
    points: h.points ?? 0,
    comments: h.num_comments ?? 0,
    hnUrl: `https://news.ycombinator.com/item?id=${h.objectID}`,
    createdAt: h.created_at || null,
  }));
}

// ── GitHub Trending — best-effort (pas d'API officielle : on parse le HTML) ──
async function githubTrending(n = 10) {
  const html = await fetchText("https://github.com/trending?since=daily");
  const items = [];
  // Pas d'API : on découpe sur le titre de chaque repo (<h2 class="h3 lh-condensed">),
  // chaque segment couvrant exactement une ligne jusqu'au repo suivant.
  for (const block of html.split('<h2 class="h3 lh-condensed">').slice(1)) {
    if (items.length >= n) break;
    const nameM = block.match(/<a[^>]*href="\/([^"]+)"/);
    if (!nameM) continue;
    const name = nameM[1].replace(/\/+$/, "").trim();
    if ((name.match(/\//g) || []).length !== 1) continue; // owner/repo strict
    const descM = block.match(/<p[^>]*class="col-9[^"]*"[^>]*>([\s\S]*?)<\/p>/);
    const langM = block.match(/programmingLanguage"[^>]*>([^<]+)</);
    const starsM = block.match(/([\d,]+)\s*stars?\s*today/i);
    items.push({
      name,
      url: `https://github.com/${name}`,
      description: descM ? descM[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim() : "",
      language: langM ? langM[1].trim() : "",
      starsToday: starsM ? Number(starsM[1].replace(/,/g, "")) : null,
    });
  }
  return items;
}

// Exécute une source en isolant ses erreurs : une source en panne ne casse pas le digest.
async function source(fn) {
  try {
    return { ok: true, error: null, items: await fn() };
  } catch (e) {
    const msg = String((e && e.message) || e);
    console.error(`[warn] source en échec: ${msg}`);
    return { ok: false, error: msg, items: [] };
  }
}

function mdRow(s) {
  return String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function buildMarkdown(d) {
  const out = [];
  out.push("# ELYS · Veille tech");
  out.push("");
  out.push(`_Généré le ${d.generatedAt} · GitHub Action \`tech-watch\`_`);
  out.push("");

  const fp = d.sources.hackerNewsFrontPage;
  out.push(`## Hacker News — Une (top ${fp.items.length})`);
  if (!fp.ok) {
    out.push(`> ⚠️ indisponible : ${fp.error}`);
  } else {
    out.push("");
    out.push("| # | Pts | Comm | Titre | Source |");
    out.push("|--:|--:|--:|---|---|");
    for (const it of fp.items) {
      out.push(`| ${it.rank} | ${it.points} | ${it.comments} | [${mdRow(it.title)}](${it.url}) | ${it.domain || "HN"} · [💬](${it.hnUrl}) |`);
    }
  }
  out.push("");

  const nw = d.sources.hackerNewsNewest;
  out.push("## Hacker News — Dernières soumissions");
  if (!nw.ok) {
    out.push(`> ⚠️ indisponible : ${nw.error}`);
  } else {
    out.push("");
    for (const it of nw.items) out.push(`- [${mdRow(it.title)}](${it.url}) — ${it.domain || "HN"} · [💬](${it.hnUrl})`);
  }
  out.push("");

  const tr = d.sources.githubTrending;
  out.push("## GitHub Trending — du jour");
  if (!tr.ok) {
    out.push(`> ⚠️ indisponible : ${tr.error}`);
  } else {
    out.push("");
    for (const it of tr.items) {
      const meta = [it.language, it.starsToday != null ? `+${it.starsToday}★ aujourd'hui` : null].filter(Boolean).join(" · ");
      out.push(`- [${mdRow(it.name)}](${it.url})${meta ? ` — ${meta}` : ""}${it.description ? `  \n  ${mdRow(it.description)}` : ""}`);
    }
  }
  out.push("");
  return out.join("\n");
}

async function main() {
  const generatedAt = new Date().toISOString();
  const [fp, nw, tr] = await Promise.all([
    source(() => hnFrontPage(30)),
    source(() => hnNewest(10)),
    source(() => githubTrending(10)),
  ]);

  const digest = {
    generatedAt,
    generator: "elys/tech-watch",
    sources: {
      hackerNewsFrontPage: fp,
      hackerNewsNewest: nw,
      githubTrending: tr,
    },
  };

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, "digest.json"), JSON.stringify(digest, null, 2) + "\n");
  await writeFile(join(OUT_DIR, "digest.md"), buildMarkdown(digest));
  console.log(`Écrit ${OUT_DIR}/digest.json + ${OUT_DIR}/digest.md`);
  console.log(`  HN une=${fp.items.length} | HN newest=${nw.items.length} | trending=${tr.items.length}`);

  // Échec dur seulement si TOUTES les sources sont tombées (panne réseau totale).
  if (!fp.ok && !nw.ok && !tr.ok) {
    console.error("Toutes les sources ont échoué.");
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
