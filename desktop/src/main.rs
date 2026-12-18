mod api;
mod app;
mod cli;
mod engine;
mod ops;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).filter(|a| !a.starts_with("-psn_")).collect();
    if args.is_empty() {
        app::run(); // opened as an app
    } else {
        std::process::exit(cli::main(args)); // `nyza upload …` in a terminal or by Claude
    }
}
