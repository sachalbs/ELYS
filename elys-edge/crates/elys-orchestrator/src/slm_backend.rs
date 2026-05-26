//! SLM backend selection.
//!
//! Default build: the deterministic `HeuristicSlm` from `elys-core` — no model,
//! no download, runs anywhere. This is the regression baseline.
//!
//! `--features slm-llama`: intended to load a quantized ~2B GGUF model via
//! llama.cpp and prompt it to emit a structured action plan. That backend is
//! the real bet (HYPOTHESIS #1 in the README) and is stubbed here so enabling
//! the feature compiles; wire in `llama-cpp-2` (or `candle`) where indicated.

use std::sync::Arc;

use elys_core::slm::Slm;

pub fn build_slm() -> Arc<dyn Slm> {
    #[cfg(feature = "slm-llama")]
    {
        match llama::LlamaSlm::from_env() {
            Ok(slm) => {
                tracing::info!("loaded llama.cpp SLM backend");
                return Arc::new(slm);
            }
            Err(e) => {
                tracing::warn!("llama backend unavailable ({e}); falling back to heuristic");
            }
        }
    }
    Arc::new(elys_core::slm::HeuristicSlm::new())
}

#[cfg(feature = "slm-llama")]
mod llama {
    use elys_core::action::Action;
    use elys_core::dom::PageSnapshot;
    use elys_core::slm::{PlannedStep, Slm, SlmError};

    /// Placeholder llama.cpp-backed planner.
    ///
    /// TODO(slm): replace the body of `plan` with a real call:
    ///   1. Render `snapshot` as a compact, token-budgeted prompt (flatten +
    ///      cap node names, include ref_ids).
    ///   2. Constrain decoding to JSON (grammar / GBNF) matching `Vec<PlannedStep>`.
    ///   3. Parse and validate every `ref_id` against the snapshot before
    ///      returning — never trust the model's ids blindly.
    pub struct LlamaSlm {
        _model_path: String,
    }

    impl LlamaSlm {
        pub fn from_env() -> Result<Self, String> {
            let path = std::env::var("ELYS_SLM_MODEL")
                .map_err(|_| "set ELYS_SLM_MODEL to a .gguf model path".to_string())?;
            if !std::path::Path::new(&path).exists() {
                return Err(format!("model not found at {path}"));
            }
            Ok(Self { _model_path: path })
        }
    }

    impl Slm for LlamaSlm {
        fn plan(&self, _instruction: &str, _snapshot: &PageSnapshot) -> Result<Vec<PlannedStep>, SlmError> {
            // Not yet implemented — see TODO above.
            let _ = Action::Key { key: "Enter".into() };
            Err(SlmError::Backend("llama backend not yet implemented".into()))
        }

        fn backend(&self) -> &str {
            "llama-2b"
        }
    }
}
