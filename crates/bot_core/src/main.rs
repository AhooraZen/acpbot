use bot_core::{media, reclaimer, scrapers, tokens};

use clap::{Parser, Subcommand};
use serde_json::json;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Parser)]
#[command(name = "bot-core")]
#[command(about = "AiChatBot native Rust accelerator")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    #[command(visible_alias = "tag-audio")]
    Tag {
        #[arg(long)]
        file: PathBuf,
        #[arg(long)]
        title: String,
        #[arg(long)]
        artist: String,
        #[arg(long)]
        album: Option<String>,
        #[arg(long)]
        year: Option<String>,
        #[arg(long)]
        cover: Option<PathBuf>,
        #[arg(long)]
        lyrics: Option<String>,
    },
    #[command(visible_alias = "resize-cover")]
    Resize {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        output: PathBuf,
        #[arg(long, default_value_t = 1024)]
        max_dim: u32,
        #[arg(long, default_value_t = 80)]
        quality: u8,
    },
    #[command(visible_alias = "make-sticker")]
    Sticker {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        output: PathBuf,
        #[arg(long, default_value_t = false)]
        pad_to_square: bool,
    },
    #[command(visible_alias = "make-gif-slideshow")]
    GifSlideshow {
        #[arg(long, num_args = 1..)]
        images: Vec<PathBuf>,
        #[arg(long)]
        output: PathBuf,
        #[arg(long, default_value_t = 800)]
        delay_ms: u32,
        #[arg(long, default_value_t = 512)]
        max_dim: u32,
    },
    #[command(visible_alias = "make-gif-collage")]
    GifCollage {
        #[arg(long, num_args = 1..)]
        images: Vec<PathBuf>,
        #[arg(long)]
        output: PathBuf,
        #[arg(long, default_value_t = 600)]
        delay_ms: u32,
        #[arg(long, default_value = "spotlight")]
        layout: String,
    },
    #[command(visible_alias = "search-jiosaavn")]
    Jiosaavn {
        #[arg(long)]
        query: String,
        #[arg(long, default_value_t = 5)]
        limit: usize,
    },
    #[command(visible_alias = "fetch-lyrics")]
    Lyrics {
        #[arg(long, default_value = "")]
        title: String,
        #[arg(long, default_value = "")]
        artist: String,
        #[arg(index = 1)]
        query: Option<String>,
        #[arg(index = 2)]
        artist_pos: Option<String>,
    },
    #[command(visible_alias = "count-tokens")]
    Tokens {
        #[arg(long, default_value = "gpt-4o")]
        model: String,
        #[arg(long)]
        text: Option<String>,
        #[arg(long)]
        file: Option<PathBuf>,
    },
    ReclaimCache {
        #[arg(long)]
        stat_path: Option<PathBuf>,
        #[arg(long)]
        max_path: Option<PathBuf>,
    },
    NukeCache {
        #[arg(long)]
        paths: Vec<PathBuf>,
    },
    GifEdit,
    Office,
    #[command(visible_alias = "backup-encrypt")]
    BackupEncrypt {
        #[arg(index = 1)]
        input: String,
        #[arg(index = 2)]
        output: String,
    },
    #[command(visible_alias = "backup-decrypt")]
    BackupDecrypt {
        #[arg(index = 1)]
        input: String,
        #[arg(index = 2)]
        output: String,
    },
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let cli = Cli::parse();

    match cli.command {
        Commands::Tag {
            file,
            title,
            artist,
            album,
            year,
            cover,
            lyrics,
        } => {
            match media::tagger::tag_audio(
                &file,
                &title,
                &artist,
                album.as_deref(),
                year.as_deref(),
                cover.as_deref(),
                lyrics.as_deref(),
            ) {
                Ok(_) => {
                    println!("{}", json!({ "success": true }));
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{}", json!({ "error": e.to_string() }));
                    ExitCode::FAILURE
                }
            }
        }
        Commands::Resize {
            input,
            output,
            max_dim,
            quality,
        } => match media::resizer::resize_image(&input, &output, max_dim, quality) {
            Ok(_) => {
                println!(
                    "{}",
                    json!({ "success": true, "output": output.to_string_lossy() })
                );
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("{}", json!({ "error": e.to_string() }));
                ExitCode::FAILURE
            }
        },
        Commands::Sticker {
            input,
            output,
            pad_to_square,
        } => match media::animation::create_sticker_file(&input, &output, pad_to_square) {
            Ok(_) => {
                println!(
                    "{}",
                    json!({ "success": true, "output": output.to_string_lossy() })
                );
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("{}", json!({ "error": e.to_string() }));
                ExitCode::FAILURE
            }
        },
        Commands::GifSlideshow {
            images,
            output,
            delay_ms,
            max_dim,
        } => {
            let path_refs: Vec<&std::path::Path> = images.iter().map(|p| p.as_path()).collect();
            match media::animation::create_gif_slideshow_files(
                &path_refs, &output, delay_ms, max_dim,
            ) {
                Ok(_) => {
                    println!(
                        "{}",
                        json!({ "success": true, "output": output.to_string_lossy() })
                    );
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{}", json!({ "error": e.to_string() }));
                    ExitCode::FAILURE
                }
            }
        }
        Commands::GifCollage {
            images,
            output,
            delay_ms,
            layout,
        } => {
            let path_refs: Vec<&std::path::Path> = images.iter().map(|p| p.as_path()).collect();
            match media::animation::create_gif_collage_files(&path_refs, &output, delay_ms, &layout)
            {
                Ok(_) => {
                    println!(
                        "{}",
                        json!({ "success": true, "output": output.to_string_lossy() })
                    );
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{}", json!({ "error": e.to_string() }));
                    ExitCode::FAILURE
                }
            }
        }
        Commands::Jiosaavn { query, limit } => {
            let client = scrapers::jiosaavn::shared_http_client();
            match scrapers::jiosaavn::search_jiosaavn(client, &query, limit).await {
                Ok(songs) => {
                    println!(
                        "{}",
                        serde_json::to_string(&songs).unwrap_or_else(|_| "[]".to_string())
                    );
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{}", json!({ "error": e.to_string() }));
                    ExitCode::FAILURE
                }
            }
        }
        Commands::Lyrics {
            title,
            artist,
            query,
            artist_pos,
        } => {
            let effective_title = if !title.is_empty() {
                title
            } else {
                query.unwrap_or_default()
            };
            let effective_artist = if !artist.is_empty() {
                artist
            } else {
                artist_pos.unwrap_or_default()
            };
            let client = scrapers::jiosaavn::shared_http_client();
            match scrapers::lyrics::fetch_lyrics(client, &effective_title, &effective_artist).await
            {
                Ok(Some(lyrics)) => {
                    println!(
                        "{}",
                        serde_json::to_string(&lyrics).unwrap_or_else(|_| "null".to_string())
                    );
                    ExitCode::SUCCESS
                }
                Ok(None) => {
                    println!("null");
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{}", json!({ "error": e.to_string() }));
                    ExitCode::FAILURE
                }
            }
        }
        Commands::Tokens { model, text, file } => {
            let content = match (text, file) {
                (Some(t), _) => t,
                (None, Some(p)) => match fs::read_to_string(p) {
                    Ok(c) => c,
                    Err(e) => {
                        eprintln!("{}", json!({ "error": format!("Cannot read file: {e}") }));
                        return ExitCode::FAILURE;
                    }
                },
                (None, None) => {
                    eprintln!(
                        "{}",
                        json!({ "error": "Either --text or --file must be provided" })
                    );
                    return ExitCode::FAILURE;
                }
            };

            match tokens::count_tokens(&model, &content) {
                Ok(count) => {
                    println!("{}", json!({ "tokens": count }));
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{}", json!({ "error": e }));
                    ExitCode::FAILURE
                }
            }
        }
        Commands::ReclaimCache {
            stat_path,
            max_path,
        } => {
            let res = match (stat_path.as_deref(), max_path.as_deref()) {
                (Some(sp), Some(mp)) => reclaimer::reclaim_page_cache_with_paths(&[sp], &[mp]),
                (Some(sp), None) => reclaimer::reclaim_page_cache_with_paths(
                    &[sp],
                    &[
                        std::path::Path::new("/sys/fs/cgroup/memory.max"),
                        std::path::Path::new("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
                    ],
                ),
                (None, Some(mp)) => reclaimer::reclaim_page_cache_with_paths(
                    &[
                        std::path::Path::new("/sys/fs/cgroup/memory.stat"),
                        std::path::Path::new("/sys/fs/cgroup/memory/memory.stat"),
                    ],
                    &[mp],
                ),
                (None, None) => reclaimer::reclaim_page_cache(),
            };
            match res {
                Ok(report) => match serde_json::to_string(&report) {
                    Ok(out) => {
                        println!("{out}");
                        ExitCode::SUCCESS
                    }
                    Err(e) => {
                        eprintln!("{}", json!({ "error": e.to_string() }));
                        ExitCode::FAILURE
                    }
                },
                Err(e) => {
                    eprintln!("{}", json!({ "error": e.to_string() }));
                    ExitCode::FAILURE
                }
            }
        }
        Commands::NukeCache { paths } => {
            let (scanned, evicted, bytes) = if paths.is_empty() {
                reclaimer::evict_paths_page_cache(reclaimer::DEFAULT_CACHE_BUST_DIRS, 25_000)
            } else {
                reclaimer::evict_paths_page_cache(&paths, 25_000)
            };
            let trimmed = reclaimer::run_malloc_trim();
            println!(
                "{}",
                json!({
                    "status": "reclaimed",
                    "fadvise_files_scanned": scanned,
                    "fadvise_files_evicted": evicted,
                    "fadvise_bytes_hinted": bytes,
                    "malloc_trimmed": trimmed,
                })
            );
            ExitCode::SUCCESS
        }
        Commands::GifEdit => {
            use std::io::Read;
            let mut input = String::new();
            if let Err(e) = std::io::stdin().read_to_string(&mut input) {
                eprintln!(
                    "{}",
                    json!({ "ok": false, "error": format!("Failed to read stdin: {e}") })
                );
                return ExitCode::FAILURE;
            }
            println!("{}", media::gif_editor::execute_gif_edit_json(&input));
            ExitCode::SUCCESS
        }
        Commands::Office => {
            use std::io::Read;
            let mut input = String::new();
            if let Err(e) = std::io::stdin().read_to_string(&mut input) {
                println!(
                    "{}",
                    json!({ "ok": false, "error": format!("Failed to read stdin: {e}") })
                );
                return ExitCode::FAILURE;
            }
            match serde_json::from_str::<bot_core::office::OfficeRequest>(&input)
                .map_err(|e| format!("Invalid office JSON: {e}"))
                .and_then(bot_core::office::execute_office_request)
            {
                Ok(()) => {
                    println!("{}", json!({ "ok": true }));
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    println!("{}", json!({ "ok": false, "error": e }));
                    ExitCode::FAILURE
                }
            }
        }
        Commands::BackupEncrypt { input, output } => {
            match bot_core::backup_crypto::run_backup_cli(true, &input, &output) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("[backup-crypto] error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Commands::BackupDecrypt { input, output } => {
            match bot_core::backup_crypto::run_backup_cli(false, &input, &output) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("[backup-crypto] error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
    }
}
