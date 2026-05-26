//! `elys-eval <dump.html>` — replay a captured DOM dump through the pruner and
//! the SLM, printing the pruned tree, prune stats and timings. The offline
//! tool for working HYPOTHESIS #1.

use std::time::Instant;

use anyhow::{Context, Result};
use elys_core::slm::{HeuristicSlm, Slm};

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let path = args.next().context("usage: elys-eval <dump.html> [instruction]")?;
    let instruction = args.next();

    let html = std::fs::read_to_string(&path).with_context(|| format!("reading {path}"))?;

    let t0 = Instant::now();
    let snap = elys_eval::prune_html(&html, 1, "file://dump", 1);
    let prune_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let s = elys_eval::stats(&snap);
    eprintln!(
        "pruned in {:.2} ms — {} nodes ({} interactive), max depth {}",
        prune_ms, s.total_nodes, s.interactive_nodes, s.max_depth
    );

    println!("{}", serde_json::to_string_pretty(&snap.root)?);

    if let Some(instruction) = instruction {
        // Show the exact prompt the 2B SLM would receive (token-thrift check).
        let user = elys_core::prompt::user_prompt(&instruction, &snap);
        eprintln!("\n=== SLM SYSTEM PROMPT ===\n{}", elys_core::prompt::SYSTEM_PROMPT);
        eprintln!("\n=== SLM USER PROMPT ===\n{user}");
        eprintln!(
            "\n=== GBNF GRAMMAR (snapshot-specialized) ===\n{}",
            elys_core::prompt::grammar_for_snapshot(&snap)
        );

        let slm = HeuristicSlm::new();
        let t1 = Instant::now();
        let plan = slm.plan(&instruction, &snap);
        let plan_ms = t1.elapsed().as_secs_f64() * 1000.0;
        eprintln!("\n--- heuristic plan for {instruction:?} ({:.2} ms) ---", plan_ms);
        match plan {
            Ok(steps) => eprintln!("{}", serde_json::to_string_pretty(&steps)?),
            Err(e) => eprintln!("no plan: {e}"),
        }
    }
    Ok(())
}
