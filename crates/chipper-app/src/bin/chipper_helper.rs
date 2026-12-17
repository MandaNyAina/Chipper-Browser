//! `chipper_helper`: CEF helper processes (renderer, GPU, utility...).

fn main() {
    std::process::exit(chipper_app::renderer::run_helper());
}
