# Shiper Browser (Rust / CEF), macOS.
# CEF binaries: $(CEF_PATH) (default ~/.local/share/cef), installed once with cef-rs'
# `export-cef-dir` (see docs/superpowers/specs/2026-12-16-cef-spike-report.md).

CEF_PATH ?= $(HOME)/.local/share/cef
export CEF_PATH
# rustup installs cargo in ~/.cargo/bin, which may not be on make's PATH.
CARGO ?= $(shell command -v cargo 2>/dev/null || echo $(HOME)/.cargo/bin/cargo)

APP := target/bundle-release/Shiper Browser.app

.PHONY: test lint bundle run

# shiper-app links cef-dll-sys, whose build script needs CEF_PATH (exported above).
test:
	$(CARGO) test --workspace

lint:
	$(CARGO) fmt --check
	$(CARGO) clippy --workspace --all-targets -- -D warnings

# Release build -> target/bundle-release/Shiper Browser.app, ad-hoc signed (without the
# signature, `codesign --verify --deep --strict` fails; the app is not Apple-signed).
bundle:
	$(CARGO) build --release -p shiper-app --bins
	$(CARGO) run --release -q -p shiper-app --bin bundle -- --release
	codesign --force --deep -s - "$(APP)"

run: bundle
	open "$(APP)"
