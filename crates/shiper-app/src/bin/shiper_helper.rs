//! `shiper_helper`: CEF helper processes (renderer, GPU, utility...).

fn main() {
    std::process::exit(shiper_app::renderer::run_helper());
}
