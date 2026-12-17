# Chipper Browser (Rust / CEF), macOS.
# CEF binaries: $(CEF_PATH) (default ~/.local/share/cef), installed once with cef-rs'
# `export-cef-dir` (see docs/superpowers/specs/2026-12-16-cef-spike-report.md).

CEF_PATH ?= $(HOME)/.local/share/cef
export CEF_PATH
# rustup installs cargo in ~/.cargo/bin, which may not be on make's PATH.
CARGO ?= $(shell command -v cargo 2>/dev/null || echo $(HOME)/.cargo/bin/cargo)

APP := target/bundle-release/Chipper Browser.app

.PHONY: test lint bundle dist run icon

# chipper-app links cef-dll-sys, whose build script needs CEF_PATH (exported above).
test:
	$(CARGO) test --workspace

lint:
	$(CARGO) fmt --check
	$(CARGO) clippy --workspace --all-targets -- -D warnings

# Release build -> target/bundle-release/Chipper Browser.app, ad-hoc signed (without the
# signature, `codesign --verify --deep --strict` fails; the app is not Apple-signed).
bundle:
	$(CARGO) build --release -p chipper-app --bins
	$(CARGO) run --release -q -p chipper-app --bin bundle -- --release
	codesign --force --deep -s - "$(APP)"

# Zip of the .app for sharing: dist/Chipper-Browser.zip (ditto keeps the bundle's symlinks,
# permissions and signature; plain `zip` does not).
dist: bundle
	mkdir -p dist
	rm -f dist/Chipper-Browser.zip
	ditto -c -k --keepParent "$(APP)" dist/Chipper-Browser.zip

# Regenerates assets/icon-1024.png, the .icns and ui/img/logo-mark.png from the logo files (committed; needs Pillow).
icon:
	python3 -I scripts/make-icon.py

run: bundle
	open "$(APP)"
