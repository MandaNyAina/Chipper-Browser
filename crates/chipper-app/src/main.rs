//! `chipper`: the browser process of Chipper Browser.

fn main() {
    std::process::exit(chipper_app::app::run_main());
}
