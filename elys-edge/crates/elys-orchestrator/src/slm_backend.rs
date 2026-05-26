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
    use elys_core::dom::PageSnapshot;
    use elys_core::prompt::{plan_from_model_output, user_prompt, SYSTEM_PROMPT};
    use elys_core::slm::{PlannedStep, Slm, SlmError};

    /// llama.cpp-backed planner.
    ///
    /// Prompt templating and response validation are done (see
    /// `elys_core::prompt`); the only piece left is the inference call. Wire
    /// `run_inference` to `llama-cpp-2` (or `candle`): load the GGUF once, and
    /// constrain decoding to JSON (GBNF grammar) for reliability on a 2B model.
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

        /// TODO(slm): real inference. Load the model once in `from_env`, then
        /// here format chat (system + user), sample with a JSON grammar, and
        /// return the raw completion. Keep max_tokens small — the answer is one
        /// object.
        fn run_inference(&self, _system: &str, _user: &str) -> Result<String, String> {
            Err("llama inference not yet wired (see TODO in slm_backend.rs)".into())
        }
    }

    impl Slm for LlamaSlm {
        fn plan(&self, instruction: &str, snapshot: &PageSnapshot) -> Result<Vec<PlannedStep>, SlmError> {
            let user = user_prompt(instruction, snapshot);
            let raw = self
                .run_inference(SYSTEM_PROMPT, &user)
                .map_err(SlmError::Backend)?;
            // Validates every element id against the snapshot before returning.
            plan_from_model_output(&raw, snapshot)
        }

        fn backend(&self) -> &str {
            "llama-2b"
        }
    }
}
