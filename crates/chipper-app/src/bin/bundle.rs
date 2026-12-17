//! Packages `Chipper Browser.app` from already-built binaries (macOS).
//!
//!   cargo build --release -p chipper-app --bins
//!   cargo run -p chipper-app --bin bundle -- --release   # -> target/bundle-release/Chipper Browser.app
//!   codesign --force --deep -s - "target/bundle-release/Chipper Browser.app"
//!
//! Without `--release` it packages target/debug into target/bundle-debug. `make bundle`
//! runs the release steps. `cef::build_util::mac::bundle` names the app and its helpers
//! after the executable, so the `chipper` binary is staged as "Chipper Browser" first.

use cef::build_util::mac::{BundleInfo, bundle};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

const APP_NAME: &str = "Chipper Browser";
const IDENTIFIER: &str = "com.chipper.browser";
const MAIN_BIN: &str = "chipper";
const HELPER_BIN: &str = "chipper_helper";

fn main() -> ExitCode {
    match run() {
        Ok(path) => {
            println!("bundled {}", path.display());
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("bundle: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<PathBuf, String> {
    let release = std::env::args().skip(1).any(|a| a == "--release");
    let profile = if release { "release" } else { "debug" };
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let target = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("../../target"));
    let target = target.canonicalize().unwrap_or(target);
    let built = target.join(profile);
    let out = target.join(format!("bundle-{profile}"));
    let staging = target.join(format!("bundle-staging-{profile}"));

    for bin in [MAIN_BIN, HELPER_BIN] {
        if !built.join(bin).is_file() {
            return Err(format!(
                "{} is missing: run `cargo build{} -p chipper-app --bins` first",
                built.join(bin).display(),
                if release { " --release" } else { "" }
            ));
        }
    }
    let io = |what: &str, e: std::io::Error| format!("{what}: {e}");
    std::fs::create_dir_all(&staging).map_err(|e| io("create staging dir", e))?;
    std::fs::copy(built.join(MAIN_BIN), staging.join(APP_NAME)).map_err(|e| io("stage main", e))?;
    std::fs::copy(built.join(HELPER_BIN), staging.join(HELPER_BIN))
        .map_err(|e| io("stage helper", e))?;

    let app = out.join(format!("{APP_NAME}.app"));
    if app.exists() {
        std::fs::remove_dir_all(&app).map_err(|e| io("remove old bundle", e))?;
    }
    let version = semver::Version::parse(env!("CARGO_PKG_VERSION")).map_err(|e| e.to_string())?;
    let info = BundleInfo::new(APP_NAME, IDENTIFIER, APP_NAME, "English", version);
    bundle(
        &out,
        &staging,
        APP_NAME,
        HELPER_BIN,
        Some(manifest.join("resources")),
        info,
    )
    .map_err(|e| e.to_string())
}
