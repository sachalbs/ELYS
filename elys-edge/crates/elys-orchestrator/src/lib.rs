//! Tauri-free core of the ELYS brain.
//!
//! Split out from the desktop binary so the state machine, IPC server and SLM
//! wiring can be built and unit-tested on headless CI without webkit2gtk.

pub mod orchestrator;
pub mod server;
pub mod slm_backend;

pub use orchestrator::Brain;
pub use server::serve;
pub use slm_backend::build_slm;
