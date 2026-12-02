use fd_app::daemon::{self, Layout};

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if let Some(action) = daemon::cli_action(&argv) {
        std::process::exit(daemon::run_cli(action, &Layout::system()));
    }
    match fd_app::multiwin::LaunchArgs::parse(&argv) {
        Ok(args) => fd_app::multiwin::set_launch(args),
        Err(e) => eprintln!("filedeck: {e}"),
    }
    fd_app::start();
}
