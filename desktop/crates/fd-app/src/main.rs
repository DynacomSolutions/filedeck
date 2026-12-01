use fd_app::daemon::{self, Layout};

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if let Some(action) = daemon::cli_action(&argv) {
        std::process::exit(daemon::run_cli(action, &Layout::system()));
    }
    fd_app::start();
}
