//! SLM backend selection.
//!
//! Default build: the deterministic `HeuristicSlm` from `elys-core` — no model,
//! no download, runs anywhere. This is the regression baseline.
//!
//! `--features slm-llama`: loads a quantized ~2B GGUF model via llama.cpp and
//! constrains decoding with a snapshot-specialized GBNF grammar so the model
//! can only emit a valid action over a real element id. This is the real bet
//! (HYPOTHESIS #1 in the README).

use std::sync::Arc;

use elys_core::slm::Slm;

pub fn build_slm() -> Arc<dyn Slm> {
    #[cfg(feature = "slm-llama")]
    {
        // If the operator points us at a model, it is a hard requirement:
        // a missing/broken model panics with guidance (per spec). Without the
        // env var we silently use the heuristic baseline so dev still works.
        if let Ok(path) = std::env::var("ELYS_SLM_MODEL") {
            tracing::info!("loading llama.cpp SLM from {path}");
            return Arc::new(llama::LlamaSlm::load(&path));
        }
        tracing::warn!("ELYS_SLM_MODEL unset; using heuristic baseline");
    }
    Arc::new(elys_core::slm::HeuristicSlm::new())
}

#[cfg(feature = "slm-llama")]
mod llama {
    use std::num::NonZeroU32;
    use std::path::Path;

    use elys_core::dom::PageSnapshot;
    use elys_core::prompt::{grammar_for_snapshot, plan_from_model_output, user_prompt, SYSTEM_PROMPT};
    use elys_core::slm::{PlannedStep, Slm, SlmError};

    use llama_cpp_2::context::params::LlamaContextParams;
    use llama_cpp_2::llama_backend::LlamaBackend;
    use llama_cpp_2::llama_batch::LlamaBatch;
    use llama_cpp_2::model::params::LlamaModelParams;
    use llama_cpp_2::model::{AddBos, LlamaModel};
    use llama_cpp_2::sampling::LlamaSampler;

    /// Hard cap on generated tokens. The answer is one short JSON object; the
    /// grammar reaches a complete production well before this.
    const MAX_NEW_TOKENS: i32 = 160;
    const N_CTX: u32 = 4096;

    /// llama.cpp-backed planner. The model + backend are loaded once; a fresh
    /// context and sampler are built per call (the grammar is snapshot-specific).
    pub struct LlamaSlm {
        backend: LlamaBackend,
        model: LlamaModel,
    }

    impl LlamaSlm {
        /// Load a GGUF model. Panics cleanly (per spec) if the file is absent
        /// or fails to load — there is no sensible fallback once the operator
        /// has explicitly requested a model.
        pub fn load(path: &str) -> Self {
            if !Path::new(path).exists() {
                panic!(
                    "Modèle GGUF introuvable à l'adresse {path}. \
                     Veuillez télécharger un modèle (ex: Qwen-2.5-1.5B-Instruct.gguf)."
                );
            }

            let backend = LlamaBackend::init()
                .unwrap_or_else(|e| panic!("Échec d'initialisation du backend llama.cpp : {e}"));

            let mut model_params = LlamaModelParams::default();
            // Optional GPU offload: ELYS_SLM_GPU_LAYERS=999 to fully offload.
            if let Ok(layers) = std::env::var("ELYS_SLM_GPU_LAYERS") {
                if let Ok(n) = layers.parse::<u32>() {
                    model_params = model_params.with_n_gpu_layers(n);
                }
            }

            let model = LlamaModel::load_from_file(&backend, path, &model_params)
                .unwrap_or_else(|e| panic!("Échec du chargement du modèle GGUF ({path}) : {e}"));

            Self { backend, model }
        }

        /// Render the ChatML prompt expected by Qwen-2.5-Instruct (and most
        /// modern instruct GGUFs). Adjust the tags if you use a different
        /// chat template.
        fn chatml(system: &str, user: &str) -> String {
            format!(
                "<|im_start|>system\n{system}<|im_end|>\n\
                 <|im_start|>user\n{user}<|im_end|>\n\
                 <|im_start|>assistant\n"
            )
        }

        /// Run constrained generation: tokenize the prompt, prime the context,
        /// then sample under the GBNF grammar until EOG or the token cap.
        fn run_inference(&self, system: &str, user: &str, grammar: &str) -> Result<String, String> {
            let prompt = Self::chatml(system, user);

            let ctx_params = LlamaContextParams::default().with_n_ctx(NonZeroU32::new(N_CTX));
            let mut ctx = self
                .model
                .new_context(&self.backend, ctx_params)
                .map_err(|e| format!("context init failed: {e}"))?;

            let tokens = self
                .model
                .str_to_token(&prompt, AddBos::Always)
                .map_err(|e| format!("tokenize failed: {e}"))?;

            let mut batch = LlamaBatch::new(tokens.len().max(512), 1);
            let last = tokens.len() as i32 - 1;
            for (i, token) in tokens.iter().enumerate() {
                batch
                    .add(*token, i as i32, &[0], i as i32 == last)
                    .map_err(|e| format!("batch add failed: {e}"))?;
            }
            ctx.decode(&mut batch).map_err(|e| format!("prefill decode failed: {e}"))?;

            // Grammar first (hard constraint), then greedy pick among allowed
            // tokens. Deterministic, which is what we want for actions.
            let grammar_sampler = LlamaSampler::grammar(&self.model, grammar, "root")
                .map_err(|e| format!("invalid GBNF grammar: {e}"))?;
            let mut sampler = LlamaSampler::chain_simple([grammar_sampler, LlamaSampler::greedy()]);

            let mut out = String::new();
            let mut n_cur = batch.n_tokens();
            let stop_at = n_cur + MAX_NEW_TOKENS;

            while n_cur < stop_at {
                let token = sampler.sample(&ctx, batch.n_tokens() - 1);
                sampler.accept(token);

                if self.model.is_eog_token(token) {
                    break;
                }

                // buffer_size 32 is ample for one token; special=false so we
                // don't render control tokens into the JSON.
                let bytes = self
                    .model
                    .token_to_piece_bytes(token, 32, false, None)
                    .map_err(|e| format!("detokenize failed: {e}"))?;
                out.push_str(&String::from_utf8_lossy(&bytes));

                batch.clear();
                batch
                    .add(token, n_cur, &[0], true)
                    .map_err(|e| format!("batch add failed: {e}"))?;
                n_cur += 1;
                ctx.decode(&mut batch).map_err(|e| format!("decode failed: {e}"))?;
            }

            Ok(out)
        }
    }

    impl Slm for LlamaSlm {
        fn plan(&self, instruction: &str, snapshot: &PageSnapshot) -> Result<Vec<PlannedStep>, SlmError> {
            // Closed-alternation grammar over THIS page's element ids — the
            // model cannot name a target that isn't on the page.
            let grammar = grammar_for_snapshot(snapshot);
            let user = user_prompt(instruction, snapshot);
            let raw = self
                .run_inference(SYSTEM_PROMPT, &user, &grammar)
                .map_err(SlmError::Backend)?;
            // Defense in depth: parse + re-validate ids against the snapshot.
            plan_from_model_output(&raw, snapshot)
        }

        fn backend(&self) -> &str {
            "llama-2b"
        }
    }
}
