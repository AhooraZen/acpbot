use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

/// Maximum character length allowed by Telegram Bot API for `copy_text` buttons.
pub const MAX_TELEGRAM_COPY_TEXT_LENGTH: usize = 250;

/// Maximum UTF-8 byte length allowed by Telegram Bot API for `callback_data`.
const MAX_CALLBACK_DATA_BYTES: usize = 64;

/// Maximum length allowed for button URLs.
const BUTTON_URL_MAX_LEN: usize = 2048;

/// Detected language metadata and cleaned copy payload for a code snippet.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedCodeInfo {
    pub canonical_lang: String,
    pub label: String,
    pub display_fa: String,
    pub display_en: String,
    pub copy_label_fa: String,
    pub copy_label_en: String,
    pub is_shell: bool,
    pub copy_text: String,
}

/// Extracted code or shell command copy item matching TypeScript `DetectedCodeInfo` JSON shape.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodeCopyItem {
    pub lang: String,
    pub display_fa: String,
    pub display_en: String,
    pub copy_label_fa: String,
    pub copy_label_en: String,
    pub copy_label: String,
    pub is_shell: bool,
    pub clean_copy_text: String,
}

impl From<DetectedCodeInfo> for CodeCopyItem {
    fn from(info: DetectedCodeInfo) -> Self {
        Self {
            lang: info.canonical_lang,
            display_fa: info.display_fa,
            display_en: info.display_en,
            copy_label_fa: info.copy_label_fa,
            copy_label_en: info.copy_label_en,
            copy_label: info.label,
            is_shell: info.is_shell,
            clean_copy_text: info.copy_text,
        }
    }
}

/// Telegram Bot API `copy_text` button payload.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CopyTextPayload {
    pub text: String,
}

/// Telegram Bot API 10.3 `disabled` marker object (`{}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DisabledPayload {}

/// Standard Telegram inline keyboard button (Bot API 10.3+).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct InlineKeyboardButton {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callback_data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub copy_text: Option<CopyTextPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled: Option<DisabledPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_custom_emoji_id: Option<String>,
}

/// Result of extracting rich `<tg-button>` tags and automatic code copy buttons.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedButtonsResult {
    pub cleaned_text: String,
    pub inline_keyboard: Vec<Vec<InlineKeyboardButton>>,
}

#[derive(Debug, Clone, Copy)]
struct LangSpec {
    canonical: &'static str,
    display_fa: &'static str,
    display_en: &'static str,
    is_shell: bool,
}

const fn lang(
    canonical: &'static str,
    display_fa: &'static str,
    display_en: &'static str,
) -> LangSpec {
    LangSpec {
        canonical,
        display_fa,
        display_en,
        is_shell: false,
    }
}

const fn shell_lang(
    canonical: &'static str,
    display_fa: &'static str,
    display_en: &'static str,
) -> LangSpec {
    LangSpec {
        canonical,
        display_fa,
        display_en,
        is_shell: true,
    }
}

fn lookup_lang_spec(key: &str) -> Option<LangSpec> {
    Some(match key {
        "sh" | "bash" | "zsh" | "shell" | "console" | "terminal" | "fish" => {
            shell_lang("bash", "Shell", "Shell")
        }
        "cmd" | "batch" => shell_lang("cmd", "CMD", "CMD"),
        "bat" => shell_lang("cmd", "Batch/CMD", "Batch"),
        "ps1" | "pwsh" | "powershell" => shell_lang("powershell", "PowerShell", "PowerShell"),
        "awk" => shell_lang("awk", "AWK", "AWK"),
        "sed" => shell_lang("sed", "Sed", "Sed"),
        "cron" => shell_lang("bash", "Cron", "Cron"),
        "crontab" => shell_lang("bash", "Crontab", "Crontab"),
        "py" | "python" | "python3" => lang("python", "Python (پایتون)", "Python"),
        "c" | "h" => lang("c", "C (سی)", "C"),
        "cpp" | "cc" | "cxx" | "hpp" => lang("cpp", "C++", "C++"),
        "c++" => lang("c++", "C++", "C++"),
        "cs" | "csharp" => lang("csharp", "C# (سی‌شارپ)", "C#"),
        "c#" => lang("c#", "C# (سی‌شارپ)", "C#"),
        "js" | "javascript" | "mjs" | "cjs" => lang("javascript", "JavaScript", "JavaScript"),
        "jsx" => lang("jsx", "JSX", "JSX"),
        "ts" | "typescript" => lang("typescript", "TypeScript", "TypeScript"),
        "tsx" => lang("tsx", "TSX", "TSX"),
        "rs" | "rust" => lang("rust", "Rust (راست)", "Rust"),
        "go" | "golang" => lang("go", "Go (گو)", "Go"),
        "java" => lang("java", "Java (جاوا)", "Java"),
        "kt" | "kotlin" | "kts" => lang("kotlin", "Kotlin (کاتلین)", "Kotlin"),
        "swift" => lang("swift", "Swift", "Swift"),
        "php" => lang("php", "PHP", "PHP"),
        "rb" | "ruby" => lang("ruby", "Ruby", "Ruby"),
        "dart" | "flutter" => lang("dart", "Dart", "Dart"),
        "lua" => lang("lua", "Lua", "Lua"),
        "luau" => lang("lua", "Luau", "Luau"),
        "r" => lang("r", "R", "R"),
        "sql" | "sqlite" | "postgres" | "mysql" => lang("sql", "SQL", "SQL"),
        "psql" | "postgresql" => lang("sql", "PostgreSQL", "PostgreSQL"),
        "mariadb" => lang("sql", "MariaDB", "MariaDB"),
        "plsql" => lang("sql", "PL/SQL", "PL/SQL"),
        "tsql" => lang("sql", "T-SQL", "T-SQL"),
        "html" | "htm" => lang("html", "HTML", "HTML"),
        "xml" => lang("xml", "XML", "XML"),
        "svg" => lang("xml", "SVG", "SVG"),
        "css" => lang("css", "CSS", "CSS"),
        "scss" => lang("scss", "SCSS", "SCSS"),
        "sass" => lang("sass", "Sass", "Sass"),
        "less" => lang("less", "Less", "Less"),
        "json" | "jsonc" | "jsonl" => lang("json", "JSON", "JSON"),
        "json5" => lang("json", "JSON5", "JSON5"),
        "yaml" | "yml" => lang("yaml", "YAML", "YAML"),
        "ansible" => lang("yaml", "Ansible", "Ansible"),
        "toml" => lang("toml", "TOML", "TOML"),
        "ini" => lang("ini", "INI/Config", "INI"),
        "conf" | "cfg" => lang("ini", "Config", "Config"),
        "env" => lang("ini", "ENV", "ENV"),
        "dotenv" => lang("ini", ".env", ".env"),
        "properties" => lang("ini", "Properties", "Properties"),
        "systemd" => lang("ini", "Systemd", "Systemd"),
        "dockerfile" | "docker" => lang("dockerfile", "Dockerfile", "Dockerfile"),
        "containerfile" => lang("dockerfile", "Containerfile", "Containerfile"),
        "makefile" | "mk" => lang("makefile", "Makefile", "Makefile"),
        "cmake" => lang("cmake", "CMake", "CMake"),
        "graphql" | "gql" => lang("graphql", "GraphQL", "GraphQL"),
        "proto" | "protobuf" => lang("protobuf", "Protobuf", "Protobuf"),
        "nginx" => lang("nginx", "Nginx", "Nginx"),
        "diff" => lang("diff", "Diff", "Diff"),
        "patch" => lang("diff", "Patch", "Patch"),
        "regex" | "regexp" => lang("regex", "Regex", "Regex"),
        "asm" | "nasm" => lang("asm", "Assembly", "Assembly"),
        "perl" | "pl" => lang("perl", "Perl", "Perl"),
        "elixir" | "ex" | "exs" => lang("elixir", "Elixir", "Elixir"),
        "haskell" | "hs" => lang("haskell", "Haskell", "Haskell"),
        "scala" => lang("scala", "Scala", "Scala"),
        "zig" => lang("zig", "Zig", "Zig"),
        "solidity" | "sol" => lang("solidity", "Solidity", "Solidity"),
        "latex" | "tex" => lang("latex", "LaTeX", "LaTeX"),
        "md" | "markdown" => lang("markdown", "Markdown", "Markdown"),
        "mdx" => lang("mdx", "MDX", "MDX"),
        "groovy" => lang("groovy", "Groovy", "Groovy"),
        "gradle" => lang("groovy", "Gradle", "Gradle"),
        "clj" | "clojure" => lang("clojure", "Clojure", "Clojure"),
        "objc" | "objective-c" | "objectivec" => lang("objectivec", "Objective-C", "Objective-C"),
        "jl" | "julia" => lang("julia", "Julia", "Julia"),
        "matlab" => lang("matlab", "MATLAB", "MATLAB"),
        "octave" => lang("matlab", "Octave", "Octave"),
        "erl" | "erlang" => lang("erlang", "Erlang", "Erlang"),
        "ml" | "ocaml" => lang("ocaml", "OCaml", "OCaml"),
        "fs" | "fsharp" | "f#" => lang("fsharp", "F#", "F#"),
        "nim" => lang("nim", "Nim", "Nim"),
        "v" | "vlang" => lang("v", "Vlang", "V"),
        "d" => lang("d", "D", "D"),
        "fortran" | "f90" => lang("fortran", "Fortran", "Fortran"),
        "pascal" => lang("pascal", "Pascal", "Pascal"),
        "delphi" => lang("delphi", "Delphi", "Delphi"),
        "wasm" => lang("wasm", "WebAssembly", "WASM"),
        "wat" => lang("wasm", "WebAssembly", "WAT"),
        "prisma" => lang("prisma", "Prisma", "Prisma"),
        "cypher" => lang("cypher", "Cypher", "Cypher"),
        "jq" => lang("jq", "JQ", "JQ"),
        "ninja" => lang("ninja", "Ninja", "Ninja"),
        "meson" => lang("meson", "Meson", "Meson"),
        "nix" => lang("nix", "Nix", "Nix"),
        "tf" | "terraform" => lang("hcl", "Terraform", "Terraform"),
        "hcl" => lang("hcl", "HCL/Terraform", "HCL"),
        "apache" => lang("apache", "Apache", "Apache"),
        "caddy" => lang("caddy", "Caddyfile", "Caddyfile"),
        "vim" | "viml" => lang("vim", "Vimscript", "Vim"),
        "vyper" => lang("vyper", "Vyper", "Vyper"),
        "move" => lang("move", "Move", "Move"),
        "cairo" => lang("cairo", "Cairo", "Cairo"),
        "verilog" => lang("verilog", "Verilog", "Verilog"),
        "sv" | "systemverilog" => lang("systemverilog", "SystemVerilog", "SystemVerilog"),
        "vhdl" => lang("vhdl", "VHDL", "VHDL"),
        "glsl" => lang("glsl", "GLSL", "GLSL"),
        "hlsl" => lang("hlsl", "HLSL", "HLSL"),
        "wgsl" => lang("wgsl", "WGSL", "WGSL"),
        "cuda" | "cu" => lang("cuda", "CUDA", "CUDA"),
        "mermaid" => lang("mermaid", "Mermaid", "Mermaid"),
        "plantuml" => lang("plantuml", "PlantUML", "PlantUML"),
        "dot" => lang("dot", "Graphviz", "Graphviz"),
        "csv" => lang("csv", "CSV", "CSV"),
        "tsv" => lang("tsv", "TSV", "TSV"),
        "http" => lang("http", "HTTP", "HTTP"),
        "rest" => lang("http", "REST/HTTP", "HTTP"),
        _ => return None,
    })
}

#[inline]
fn is_regex_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn line_matches_shell_prefix(line: &str) -> bool {
    if line.is_empty() {
        return false;
    }

    if let Some(rest) = line.strip_prefix('$').or_else(|| line.strip_prefix('❯')) {
        return rest.chars().next().is_some_and(char::is_whitespace);
    }
    if let Some(rest) = line.strip_prefix('#') {
        let trimmed = rest.trim_start_matches(char::is_whitespace);
        return trimmed.len() < rest.len()
            && trimmed
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_lowercase);
    }

    if line == "pwd" || line == "clear" || line == "history" {
        return true;
    }

    // PowerShell Verb-Noun commands: (?:Get|Set|New|Remove)-[A-Z]\w+
    for prefix in ["Get-", "Set-", "New-", "Remove-"] {
        if let Some(rest) = line.strip_prefix(prefix) {
            let mut chars = rest.chars();
            if chars.next().is_some_and(|c| c.is_ascii_uppercase())
                && chars.next().is_some_and(is_regex_word_char)
            {
                return true;
            }
        }
    }

    // termux-[a-z0-9-]+\b
    if let Some(rest) = line.strip_prefix("termux-") {
        let name_len = rest
            .bytes()
            .take_while(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
            .count();
        if name_len > 0
            && rest[name_len..]
                .chars()
                .next()
                .is_none_or(|c| !is_regex_word_char(c))
        {
            return true;
        }
    }

    // `ls(?:\s+|-|$)`
    if let Some(rest) = line.strip_prefix("ls") {
        if rest.is_empty()
            || rest.starts_with('-')
            || rest.chars().next().is_some_and(char::is_whitespace)
        {
            return true;
        }
    }

    // Word-boundary-only commands (no trailing whitespace required)
    for kw in [
        "id", "groups", "last", "w", "uptime", "dmesg", "lsmod", "lspci", "lsusb", "make",
        "ipconfig", "tasklist",
    ] {
        if let Some(rest) = line.strip_prefix(kw) {
            if rest.chars().next().is_none_or(|c| !is_regex_word_char(c)) {
                return true;
            }
        }
    }

    // First whitespace-delimited token lookup (`<cmd>\s+`)
    let Some(ws_idx) = line.find(char::is_whitespace) else {
        return false;
    };
    let cmd = &line[..ws_idx];

    if cmd == "go" {
        let sub = line[ws_idx..].trim_start_matches(char::is_whitespace);
        for action in [
            "run", "build", "test", "install", "mod", "get", "vet", "fmt",
        ] {
            if let Some(rest) = sub.strip_prefix(action) {
                if rest.chars().next().is_none_or(|c| !is_regex_word_char(c)) {
                    return true;
                }
            }
        }
        return false;
    }

    matches!(
        cmd,
        "sudo"
            | "doas"
            | "su"
            | "pkg"
            | "adb"
            | "fastboot"
            | "pacman"
            | "yay"
            | "paru"
            | "apt"
            | "apt-get"
            | "apt-cache"
            | "dnf"
            | "yum"
            | "apk"
            | "zypper"
            | "brew"
            | "flatpak"
            | "snap"
            | "nix"
            | "nix-env"
            | "nix-shell"
            | "choco"
            | "winget"
            | "scoop"
            | "systemctl"
            | "journalctl"
            | "service"
            | "docker"
            | "docker-compose"
            | "podman"
            | "kubectl"
            | "helm"
            | "terraform"
            | "ansible"
            | "ansible-playbook"
            | "vagrant"
            | "pm2"
            | "ufw"
            | "iptables"
            | "nft"
            | "firewall-cmd"
            | "wg"
            | "wg-quick"
            | "tailscale"
            | "cloudflared"
            | "xray"
            | "sing-box"
            | "v2ray"
            | "git"
            | "gh"
            | "glab"
            | "curl"
            | "wget"
            | "ssh"
            | "ssh-keygen"
            | "ssh-copy-id"
            | "scp"
            | "rsync"
            | "ping"
            | "traceroute"
            | "mtr"
            | "dig"
            | "nslookup"
            | "host"
            | "nmap"
            | "nc"
            | "netcat"
            | "socat"
            | "tcpdump"
            | "tshark"
            | "ip"
            | "ifconfig"
            | "netstat"
            | "ss"
            | "lsof"
            | "tar"
            | "unzip"
            | "zip"
            | "gzip"
            | "gunzip"
            | "7z"
            | "xz"
            | "zstd"
            | "chmod"
            | "chown"
            | "chgrp"
            | "mkdir"
            | "rm"
            | "rmdir"
            | "cp"
            | "mv"
            | "dir"
            | "cat"
            | "tac"
            | "nl"
            | "grep"
            | "egrep"
            | "fgrep"
            | "rg"
            | "awk"
            | "sed"
            | "cut"
            | "tr"
            | "find"
            | "fd"
            | "locate"
            | "which"
            | "whereis"
            | "xargs"
            | "head"
            | "tail"
            | "less"
            | "more"
            | "wc"
            | "sort"
            | "uniq"
            | "tee"
            | "du"
            | "df"
            | "free"
            | "top"
            | "htop"
            | "btop"
            | "iotop"
            | "vmstat"
            | "iostat"
            | "ps"
            | "pgrep"
            | "kill"
            | "killall"
            | "pkill"
            | "nohup"
            | "tmux"
            | "screen"
            | "ln"
            | "mount"
            | "umount"
            | "dd"
            | "fdisk"
            | "parted"
            | "lsblk"
            | "blkid"
            | "uname"
            | "hostname"
            | "timedatectl"
            | "localectl"
            | "whoami"
            | "sysctl"
            | "modprobe"
            | "env"
            | "export"
            | "alias"
            | "unalias"
            | "source"
            | "echo"
            | "printf"
            | "read"
            | "cd"
            | "crontab"
            | "at"
            | "watch"
            | "time"
            | "strace"
            | "ltrace"
            | "gdb"
            | "valgrind"
            | "bun"
            | "bunx"
            | "npm"
            | "npx"
            | "pnpm"
            | "yarn"
            | "node"
            | "deno"
            | "tsx"
            | "ts-node"
            | "python"
            | "python3"
            | "pip"
            | "pip3"
            | "uv"
            | "poetry"
            | "pipenv"
            | "conda"
            | "mamba"
            | "pytest"
            | "uvicorn"
            | "gunicorn"
            | "alembic"
            | "cargo"
            | "rustc"
            | "rustup"
            | "gcc"
            | "g++"
            | "clang"
            | "clang++"
            | "cmake"
            | "ninja"
            | "meson"
            | "mvn"
            | "gradle"
            | "dotnet"
            | "php"
            | "composer"
            | "artisan"
            | "ruby"
            | "gem"
            | "bundle"
            | "rails"
            | "flutter"
            | "dart"
            | "swift"
            | "xcodebuild"
            | "ffmpeg"
            | "ffprobe"
            | "yt-dlp"
            | "imagemagick"
            | "convert"
            | "magick"
            | "jq"
            | "yq"
            | "openssl"
            | "gpg"
            | "sqlite3"
            | "psql"
            | "mysql"
            | "mysqldump"
            | "redis-cli"
            | "mongo"
            | "mongosh"
            | "prisma"
            | "drizzle-kit"
            | "vercel"
            | "wrangler"
            | "flyctl"
            | "supabase"
            | "wsl"
            | "netsh"
            | "taskkill"
            | "Invoke-WebRequest"
            | "iwr"
            | "irm"
    )
}

fn matches_shell_command_prefix(text: &str) -> bool {
    text.split('\n').any(line_matches_shell_prefix)
}

static SHEBANG_SH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:ba|z|fi|da|k)?sh\b").expect("invariant: valid regex"));
static SHEBANG_JS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:node|bun|deno)").expect("invariant: valid regex"));
static DOCKERFILE_INSTR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^(?:FROM|RUN|COPY|WORKDIR|ENTRYPOINT|CMD|ENV|EXPOSE)\s+")
        .expect("invariant: valid regex")
});
static DOCKERFILE_FROM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^FROM\s+\S+").expect("invariant: valid regex"));
static C_INCLUDE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?m)^\s*#include\s*[<"][^>"]+[>"]"#).expect("invariant: valid regex")
});
static CPP_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)#include\s*<(?:iostream|vector|string|map|unordered_map|algorithm|memory|optional|sstream)>")
        .expect("invariant: valid regex")
});
static CPP_SYNTAX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:std::|cout\s*<<|cin\s*>>|namespace\s+\w+|template\s*<|nullptr\b|class\s+\w+\s*[:{])",
    )
    .expect("invariant: valid regex")
});
static C_MAIN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:int\s+main\s*\(|printf\s*\(|scanf\s*\(|malloc\s*\(|sizeof\s*\()")
        .expect("invariant: valid regex")
});
static CPP_QUICK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:std::|cout\s*<<|nullptr\b)").expect("invariant: valid regex")
});
static CSHARP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\busing\s+System\b|\bConsole\.Write(?:Line)?\s*\(")
        .expect("invariant: valid regex")
});
static RUST_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:fn\s+main\s*\(\)|pub\s+fn\s+|let\s+mut\s+|impl(?:<[^>]+>)?\s+\w+|println!\s*\(|#\[derive\()")
        .expect("invariant: valid regex")
});
static GO_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:package\s+main\b|func\s+\w+\s*\(|fmt\.Print(?:ln|f)?\s*\(|go\s+func\s*\()")
        .expect("invariant: valid regex")
});
static JAVA_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"\b(?:public\s+static\s+void\s+main|System\.out\.print(?:ln)?\s*\(|import\s+java\.)",
    )
    .expect("invariant: valid regex")
});
static PHP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^<\?php\b|\$_(?:GET|POST|SERVER|SESSION)\b|\$[a-zA-Z_]\w*\s*->")
        .expect("invariant: valid regex")
});
static PY_DEF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^(?:def|async\s+def|class)\s+\w+\s*(?:\([^)]*\))?\s*:")
        .expect("invariant: valid regex")
});
static PY_IMPORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^(?:from\s+[\w.]+\s+import\s+|import\s+[\w.]+(?:\s+as\s+\w+)?\s*$)")
        .expect("invariant: valid regex")
});
static PY_MAIN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"if\s+__name__\s*==\s*["']__main__["']\s*:"#).expect("invariant: valid regex")
});
static PY_PRINT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bprint\s*\(").expect("invariant: valid regex"));
static SQL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^\s*(?:SELECT\s+[\s\S]+?\s+FROM\s+|INSERT\s+INTO\s+|UPDATE\s+\w+\s+SET\s+|DELETE\s+FROM\s+|CREATE\s+(?:TABLE|INDEX|VIEW|DATABASE)\s+|ALTER\s+TABLE\s+|DROP\s+TABLE\s+|PRAGMA\s+\w+)")
        .expect("invariant: valid regex")
});
static JSON_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""[^"]+"\s*:"#).expect("invariant: valid regex"));
static HTML_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^\s*(?:<!DOCTYPE\s+html>|<html\b|<div\b|<script\b|<style\b|<table\b|<svg\b)")
        .expect("invariant: valid regex")
});
static CSS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)(?:^|\n)\s*[.#]?[a-zA-Z0-9_-]+\s*\{[^}]*\b(?:display|color|background|margin|padding|font-size|flex|grid)\s*:")
        .expect("invariant: valid regex")
});
static TS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:interface\s+\w+\s*\{|type\s+\w+\s*=|export\s+(?:interface|type)\s+|:\s*(?:string|number|boolean|unknown|any|Record<|Array<|Promise<))")
        .expect("invariant: valid regex")
});
static JS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(?:const|let|var)\s+\w+\s*=|\bfunction\s+\w+\s*\(|\bconsole\.(?:log|error|warn)\s*\(|=>\s*[{(]|\bmodule\.exports\b|\bexport\s+(?:default|const|function|async)\b")
        .expect("invariant: valid regex")
});
static SHELL_PIPE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:\s+\|\s+(?:grep|awk|sed|jq|xargs|sort|uniq|head|tail|wc)\b|\s+&&\s+|\s+--[a-z0-9-]+(?:=|\s|$))")
        .expect("invariant: valid regex")
});
static YAML_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^[a-zA-Z0-9_-]+:[ \t]*[^\r\n]*\r?\n[a-zA-Z0-9_-]+:[ \t]*[^\r\n]*")
        .expect("invariant: valid regex")
});
static PRE_BLOCK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<pre(?:\s+class="([^"]*)")?>([\s\S]*?)</pre>"#)
        .expect("invariant: valid regex")
});
static CODE_CLASS_LANG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)<code\s+class="language-([^"]+)""#).expect("invariant: valid regex")
});
static CODE_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)</?code[^>]*>").expect("invariant: valid regex"));
static PIPE_TABLE_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*\|.+\|\s*$").expect("invariant: valid regex"));
static INLINE_BACKTICK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"`([^`\r\n]{3,256})`").expect("invariant: valid regex"));
static STRICT_TG_BUTTON_URI_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^tg://(?:resolve\?domain=[A-Za-z0-9_]{3,}(?:&[A-Za-z0-9_]+=[A-Za-z0-9_.-]+)*|join\?invite=[A-Za-z0-9_-]+|addstickers\?set=[A-Za-z0-9_]+|openmessage\?user_id=\d+&message_id=\d+)$")
        .expect("invariant: valid regex")
});
static HTML_TAG_STRIP_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<[^>]+>").expect("invariant: valid regex"));
static MULTI_NEWLINE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n{3,}").expect("invariant: valid regex"));

/// Returns `true` when `text` looks like a standalone shell / CLI command snippet.
pub fn is_standalone_shell_command(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let trimmed = text.trim().trim_matches('`').trim();
    if trimmed.is_empty() || trimmed.chars().count() > 600 {
        return false;
    }
    matches_shell_command_prefix(trimmed)
}

fn strip_line_prompt(line: &str) -> &str {
    let trimmed = line.trim_start();
    let after_prompt = if let Some(rest) = trimmed.strip_prefix(">>>") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix('$') {
        rest
    } else if let Some(rest) = trimmed.strip_prefix('❯') {
        rest
    } else {
        return line;
    };
    if after_prompt.chars().next().is_some_and(char::is_whitespace) {
        after_prompt.trim_start()
    } else {
        line
    }
}

/// Strips leading `$ `, `❯ `, or `>>> ` prompts from each line of a shell/REPL snippet.
pub fn strip_shell_prompts(code: &str) -> String {
    code.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .map(strip_line_prompt)
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

fn build_detected_info(spec: LangSpec, raw: &str, is_fa: bool) -> DetectedCodeInfo {
    let clean_copy_text = if spec.is_shell {
        strip_shell_prompts(raw)
    } else {
        raw.to_string()
    };
    let copy_label_fa = format!("◈ کپی کد {}", spec.display_fa);
    let copy_label_en = format!("◈ Copy {}", spec.display_en);
    let label = if is_fa {
        copy_label_fa.clone()
    } else {
        copy_label_en.clone()
    };
    DetectedCodeInfo {
        canonical_lang: spec.canonical.to_string(),
        label,
        display_fa: spec.display_fa.to_string(),
        display_en: spec.display_en.to_string(),
        copy_label_fa,
        copy_label_en,
        is_shell: spec.is_shell,
        copy_text: clean_copy_text,
    }
}

/// Detects the programming language or shell command type and builds Persian/English copy labels.
///
/// Defaults `label` to Persian (`is_fa = true`), matching TypeScript's default parameter.
/// Use [`detect_code_language_and_label_for_locale`] to pick English or Persian explicitly.
pub fn detect_code_language_and_label(code: &str, declared_lang: Option<&str>) -> DetectedCodeInfo {
    detect_code_language_and_label_for_locale(code, declared_lang, true)
}

/// Locale-aware variant of [`detect_code_language_and_label`].
pub fn detect_code_language_and_label_for_locale(
    code: &str,
    declared_lang: Option<&str>,
    is_fa: bool,
) -> DetectedCodeInfo {
    let raw = code.trim();
    let hint_lower = declared_lang.unwrap_or("").trim().to_ascii_lowercase();
    let hint_key = hint_lower.strip_prefix("language-").unwrap_or(&hint_lower);

    if !hint_key.is_empty() {
        if let Some(spec) = lookup_lang_spec(hint_key) {
            return build_detected_info(spec, raw, is_fa);
        }
    }

    let first_line = raw
        .split('\n')
        .next()
        .map(|l| l.strip_suffix('\r').unwrap_or(l).trim())
        .unwrap_or("");

    // 1. Shebang check
    if first_line.starts_with("#!") {
        let lower = first_line.to_ascii_lowercase();
        if lower.contains("python") {
            return build_detected_info(lookup_lang_spec("python").expect("python"), raw, is_fa);
        }
        if SHEBANG_SH_RE.is_match(first_line) {
            return build_detected_info(lookup_lang_spec("bash").expect("bash"), raw, is_fa);
        }
        if SHEBANG_JS_RE.is_match(first_line) {
            return build_detected_info(
                lookup_lang_spec("javascript").expect("javascript"),
                raw,
                is_fa,
            );
        }
        if lower.contains("perl") {
            return build_detected_info(lookup_lang_spec("perl").expect("perl"), raw, is_fa);
        }
        if lower.contains("ruby") {
            return build_detected_info(lookup_lang_spec("ruby").expect("ruby"), raw, is_fa);
        }
        if lower.contains("php") {
            return build_detected_info(lookup_lang_spec("php").expect("php"), raw, is_fa);
        }
    }

    // 2. Dockerfile
    if DOCKERFILE_INSTR_RE.is_match(raw) && DOCKERFILE_FROM_RE.is_match(raw) {
        return build_detected_info(
            lookup_lang_spec("dockerfile").expect("dockerfile"),
            raw,
            is_fa,
        );
    }

    // 3. C / C++ / C#
    if C_INCLUDE_RE.is_match(raw) {
        if CPP_HEADER_RE.is_match(raw) || CPP_SYNTAX_RE.is_match(raw) {
            return build_detected_info(lookup_lang_spec("cpp").expect("cpp"), raw, is_fa);
        }
        return build_detected_info(lookup_lang_spec("c").expect("c"), raw, is_fa);
    }
    if C_MAIN_RE.is_match(raw) && raw.contains([';', '{', '}']) {
        if CPP_QUICK_RE.is_match(raw) {
            return build_detected_info(lookup_lang_spec("cpp").expect("cpp"), raw, is_fa);
        }
        return build_detected_info(lookup_lang_spec("c").expect("c"), raw, is_fa);
    }
    if CSHARP_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("csharp").expect("csharp"), raw, is_fa);
    }

    // 4. Rust / Go / Java / PHP
    if RUST_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("rust").expect("rust"), raw, is_fa);
    }
    if GO_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("go").expect("go"), raw, is_fa);
    }
    if JAVA_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("java").expect("java"), raw, is_fa);
    }
    if PHP_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("php").expect("php"), raw, is_fa);
    }

    // 5. Python
    if PY_DEF_RE.is_match(raw)
        || PY_IMPORT_RE.is_match(raw)
        || PY_MAIN_RE.is_match(raw)
        || (PY_PRINT_RE.is_match(raw) && !raw.contains([';', '{', '}']))
    {
        return build_detected_info(lookup_lang_spec("python").expect("python"), raw, is_fa);
    }

    // 6. SQL
    if SQL_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("sql").expect("sql"), raw, is_fa);
    }

    // 7. JSON / HTML / CSS
    if ((raw.starts_with('{') && raw.ends_with('}'))
        || (raw.starts_with('[') && raw.ends_with(']')))
        && JSON_KEY_RE.is_match(raw)
    {
        return build_detected_info(lookup_lang_spec("json").expect("json"), raw, is_fa);
    }
    if HTML_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("html").expect("html"), raw, is_fa);
    }
    if CSS_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("css").expect("css"), raw, is_fa);
    }

    // 8. TypeScript / JavaScript
    if TS_RE.is_match(raw) {
        return build_detected_info(
            lookup_lang_spec("typescript").expect("typescript"),
            raw,
            is_fa,
        );
    }
    if JS_RE.is_match(raw) {
        return build_detected_info(
            lookup_lang_spec("javascript").expect("javascript"),
            raw,
            is_fa,
        );
    }

    // 9. Shell / CLI commands
    if matches_shell_command_prefix(raw) || SHELL_PIPE_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("bash").expect("bash"), raw, is_fa);
    }

    // 10. YAML (multi-line key: value without braces/semicolons)
    if !raw.contains(['{', '}', ';']) && YAML_RE.is_match(raw) {
        return build_detected_info(lookup_lang_spec("yaml").expect("yaml"), raw, is_fa);
    }

    let upper_hint = hint_key.to_ascii_uppercase();
    let (display_fa, display_en, copy_label_fa, copy_label_en) = if hint_key.is_empty() {
        (
            "کد".to_string(),
            "Code".to_string(),
            "◈ کپی کد".to_string(),
            "◈ Copy Code".to_string(),
        )
    } else {
        (
            upper_hint.clone(),
            upper_hint.clone(),
            format!("◈ کپی کد {upper_hint}"),
            format!("◈ Copy {upper_hint}"),
        )
    };
    let label = if is_fa {
        copy_label_fa.clone()
    } else {
        copy_label_en.clone()
    };

    DetectedCodeInfo {
        canonical_lang: if hint_key.is_empty() {
            "code".to_string()
        } else {
            hint_key.to_string()
        },
        label,
        display_fa,
        display_en,
        copy_label_fa,
        copy_label_en,
        is_shell: false,
        copy_text: raw.to_string(),
    }
}

fn repair_unclosed_fences(text: &str) -> Cow<'_, str> {
    crate::repair_unclosed_markdown(text)
}

#[derive(Debug)]
struct FenceSpan<'a> {
    start: usize,
    end: usize,
    lang: &'a str,
    info_tail: &'a str,
    body: &'a str,
    fence_char: u8,
    fence_len: usize,
}

fn is_lang_tag_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'#' | b'.' | b'-')
}

/// Finds next CommonMark fenced code block (` ``` ` or ` ~~~ `).
/// Enforces: 0-3 leading spaces at line start, >=3 matching fence chars,
/// no backticks in backtick-fence info string, and closing fence >= opening length.
/// When `require_newline` is true, the opening line must end with `\r?\n`.
/// When `unclosed_to_eof` is true, an unclosed fence extends to EOF instead of returning `None`.
fn find_next_fence(
    text: &str,
    from: usize,
    require_newline: bool,
    unclosed_to_eof: bool,
) -> Option<FenceSpan<'_>> {
    let bytes = text.as_bytes();
    let mut line_start = from;
    if line_start > 0 && line_start <= bytes.len() && bytes[line_start - 1] != b'\n' {
        let rel = bytes[line_start..].iter().position(|&b| b == b'\n')?;
        line_start += rel + 1;
    }

    while line_start < bytes.len() {
        let line_end = bytes[line_start..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|rel| line_start + rel)
            .unwrap_or(bytes.len());
        let line_no_cr = if line_end > line_start && bytes[line_end - 1] == b'\r' {
            line_end - 1
        } else {
            line_end
        };

        let mut spaces = 0usize;
        while line_start + spaces < line_no_cr && spaces < 3 && bytes[line_start + spaces] == b' ' {
            spaces += 1;
        }
        let fence_pos = line_start + spaces;
        if fence_pos + 2 < line_no_cr {
            let fence_char = bytes[fence_pos];
            if fence_char == b'`' || fence_char == b'~' {
                let mut fence_len = 0usize;
                while fence_pos + fence_len < line_no_cr
                    && bytes[fence_pos + fence_len] == fence_char
                {
                    fence_len += 1;
                }
                if fence_len >= 3 {
                    let info_start = fence_pos + fence_len;
                    let info_valid =
                        fence_char == b'~' || !bytes[info_start..line_no_cr].contains(&b'`');
                    let has_nl = line_end < bytes.len() && bytes[line_end] == b'\n';

                    if info_valid && (!require_newline || has_nl) {
                        let mut lang_start = info_start;
                        while lang_start < line_no_cr
                            && matches!(bytes[lang_start], b' ' | b'\t')
                        {
                            lang_start += 1;
                        }
                        let mut lang_end = lang_start;
                        while lang_end < line_no_cr && is_lang_tag_byte(bytes[lang_end]) {
                            lang_end += 1;
                        }
                        let lang = &text[lang_start..lang_end];
                        let info_tail = text[lang_end..line_no_cr].trim();
                        let body_start = if has_nl { line_end + 1 } else { line_end };

                        let mut scan = body_start;
                        while scan <= bytes.len() {
                            let c_end = bytes[scan..]
                                .iter()
                                .position(|&b| b == b'\n')
                                .map(|rel| scan + rel)
                                .unwrap_or(bytes.len());
                            let c_no_cr = if c_end > scan && bytes[c_end - 1] == b'\r' {
                                c_end - 1
                            } else {
                                c_end
                            };

                            let mut c_spaces = 0usize;
                            while scan + c_spaces < c_no_cr
                                && c_spaces < 3
                                && bytes[scan + c_spaces] == b' '
                            {
                                c_spaces += 1;
                            }
                            let c_pos = scan + c_spaces;
                            let mut c_len = 0usize;
                            while c_pos + c_len < c_no_cr && bytes[c_pos + c_len] == fence_char {
                                c_len += 1;
                            }
                            if c_len >= fence_len
                                && bytes[c_pos + c_len..c_no_cr]
                                    .iter()
                                    .all(|&b| b == b' ' || b == b'\t')
                            {
                                return Some(FenceSpan {
                                    start: line_start,
                                    end: c_no_cr,
                                    lang,
                                    info_tail,
                                    body: &text[body_start..scan],
                                    fence_char,
                                    fence_len,
                                });
                            }
                            if c_end == bytes.len() {
                                break;
                            }
                            scan = c_end + 1;
                        }
                        // Unclosed valid fence extends to EOF in CommonMark; return span when
                        // requested, otherwise stop immediately to avoid O(n²) rescanning.
                        if unclosed_to_eof {
                            return Some(FenceSpan {
                                start: line_start,
                                end: bytes.len(),
                                lang,
                                info_tail,
                                body: &text[body_start..],
                                fence_char,
                                fence_len,
                            });
                        }
                        return None;
                    }
                }
            }
        }

        if line_end == bytes.len() {
            break;
        }
        line_start = line_end + 1;
    }
    None
}

fn dedup_key(s: &str) -> String {
    s.chars().take(256).collect()
}

/// Extracts all code blocks and standalone shell commands from Markdown/HTML text (up to 6 items).
pub fn extract_code_and_command_copy_items(markdown: &str, is_fa: bool) -> Vec<CodeCopyItem> {
    if markdown.is_empty() {
        return Vec::new();
    }
    let mut items = Vec::new();
    let mut seen_copy_texts = HashSet::new();

    let mut add_candidate = |info: DetectedCodeInfo| {
        let clean = info.copy_text.trim();
        if clean.chars().count() < 2 {
            return;
        }
        let key = dedup_key(clean);
        if seen_copy_texts.insert(key) {
            items.push(CodeCopyItem::from(info));
        }
    };

    // 1. Fenced code blocks
    let repaired = repair_unclosed_fences(markdown);
    let mut without_fences = String::with_capacity(repaired.len());
    let mut cursor = 0usize;
    while let Some(span) = find_next_fence(&repaired, cursor, false, false) {
        without_fences.push_str(&repaired[cursor..span.start]);
        let trimmed_code = span.body.trim();
        if !trimmed_code.is_empty() {
            add_candidate(detect_code_language_and_label_for_locale(
                trimmed_code,
                Some(span.lang),
                is_fa,
            ));
        }
        cursor = span.end;
    }
    without_fences.push_str(&repaired[cursor..]);

    // 2. HTML <pre><code class="language-...">...</code></pre>
    if without_fences.contains("<pre") || without_fences.contains("<PRE") {
        let mut stripped_pre = String::with_capacity(without_fences.len());
        let mut last = 0usize;
        for caps in PRE_BLOCK_RE.captures_iter(&without_fences) {
            let full = caps.get(0).expect("group 0");
            stripped_pre.push_str(&without_fences[last..full.start()]);
            let cls = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let inner = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            let hint = CODE_CLASS_LANG_RE
                .captures(inner)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str())
                .unwrap_or(cls);
            let stripped_code = CODE_TAG_RE.replace_all(inner, "");
            let plain = unescape_html_entities(&stripped_code);
            let plain_trimmed = plain.trim();
            if !plain_trimmed.is_empty() && !PIPE_TABLE_LINE_RE.is_match(plain_trimmed) {
                add_candidate(detect_code_language_and_label_for_locale(
                    plain_trimmed,
                    Some(hint),
                    is_fa,
                ));
            }
            last = full.end();
        }
        stripped_pre.push_str(&without_fences[last..]);
        without_fences = stripped_pre;
    }

    // 3. Standalone inline backtick shell commands
    if without_fences.contains('`') {
        for caps in INLINE_BACKTICK_RE.captures_iter(&without_fences) {
            let candidate = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
            if is_standalone_shell_command(candidate) {
                add_candidate(detect_code_language_and_label_for_locale(
                    candidate,
                    Some("bash"),
                    is_fa,
                ));
            }
        }
    }

    // 4. Standalone unfenced shell command lines
    for line in without_fences.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let trimmed = line.trim_start();
        let cleaned = trimmed
            .strip_prefix('>')
            .map(str::trim_start)
            .unwrap_or(trimmed)
            .trim();
        let char_len = cleaned.chars().count();
        if (4..=256).contains(&char_len)
            && !cleaned.starts_with('<')
            && !cleaned.starts_with('|')
            && is_standalone_shell_command(cleaned)
        {
            add_candidate(detect_code_language_and_label_for_locale(
                cleaned,
                Some("bash"),
                is_fa,
            ));
        }
    }

    items.truncate(6);
    items
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn escape_html_attr(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("&#10;");
            }
            '\n' => out.push_str("&#10;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Injects Bot API 10.3 `<tg-button-row><tg-button type="copy_text" ...>` beneath fenced code
/// blocks and auto-populates missing language tags on untagged code fences.
pub fn inject_rich_code_copy_buttons(markdown: &str, is_fa: bool) -> String {
    if markdown.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(markdown.len() + 64);
    let mut cursor = 0usize;

    while let Some(span) = find_next_fence(markdown, cursor, true, false) {
        out.push_str(&markdown[cursor..span.start]);

        // Skip injection if already immediately followed by `<tg-button-row`
        let trailing = markdown[span.end..].trim_start();
        if trailing.starts_with("<tg-button-row") {
            out.push_str(&markdown[span.start..span.end]);
            cursor = span.end;
            continue;
        }

        let trimmed = span.body.trim();
        if trimmed.is_empty() {
            out.push_str(&markdown[span.start..span.end]);
            cursor = span.end;
            continue;
        }

        let info = detect_code_language_and_label_for_locale(trimmed, Some(span.lang), is_fa);
        let effective_lang = if !span.lang.is_empty() {
            span.lang
        } else if info.canonical_lang != "code" {
            &info.canonical_lang
        } else {
            ""
        };
        let body_no_trailing_nl = span.body.strip_suffix('\n').unwrap_or(span.body);
        let fence_str: String =
            std::iter::repeat_n(span.fence_char as char, span.fence_len).collect();
        let clean_block = if span.info_tail.is_empty() {
            format!("{fence_str}{effective_lang}\n{body_no_trailing_nl}\n{fence_str}")
        } else if effective_lang.is_empty() {
            format!(
                "{fence_str}{}\n{body_no_trailing_nl}\n{fence_str}",
                span.info_tail
            )
        } else {
            format!(
                "{fence_str}{effective_lang} {}\n{body_no_trailing_nl}\n{fence_str}",
                span.info_tail
            )
        };

        if info.copy_text.is_empty()
            || info.copy_text.chars().count() > MAX_TELEGRAM_COPY_TEXT_LENGTH
        {
            out.push_str(&clean_block);
        } else {
            out.push_str(&clean_block);
            out.push_str("\n\n<tg-button-row><tg-button type=\"copy_text\" text=\"");
            out.push_str(&escape_html_attr(&info.copy_text));
            out.push_str("\">");
            out.push_str(&escape_html(&info.label));
            out.push_str("</tg-button></tg-button-row>\n");
        }
        cursor = span.end;
    }

    out.push_str(&markdown[cursor..]);
    out
}

// ---------------------------------------------------------------------------
// Quote-aware XML/HTML tag & attribute parsing
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
struct ParsedAttr<'a> {
    name: &'a str,
    value: Option<&'a str>,
}

fn parse_tag_attrs(attrs: &str) -> Vec<ParsedAttr<'_>> {
    let bytes = attrs.as_bytes();
    let mut out = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'/' || bytes[i] == b'>' {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && !matches!(bytes[i], b'=' | b'/' | b'>')
        {
            i += 1;
        }
        let name = &attrs[name_start..i];
        if name.is_empty() {
            i += 1;
            continue;
        }

        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let val_start = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                let value = &attrs[val_start..i];
                if i < bytes.len() && bytes[i] == quote {
                    i += 1;
                }
                out.push(ParsedAttr {
                    name,
                    value: Some(value),
                });
            } else {
                let val_start = i;
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'"' | b'\'' | b'=' | b'<' | b'>' | b'`')
                {
                    i += 1;
                }
                out.push(ParsedAttr {
                    name,
                    value: Some(&attrs[val_start..i]),
                });
            }
        } else {
            out.push(ParsedAttr { name, value: None });
        }
    }

    out
}

/// Quote-aware attribute lookup (ASCII case-insensitive), returning the raw value if present.
pub fn read_tag_attr<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    parse_tag_attrs(attrs)
        .into_iter()
        .find(|attr| attr.name.eq_ignore_ascii_case(name))
        .and_then(|attr| attr.value)
}

fn has_disabled_attr(attrs: &str) -> bool {
    parse_tag_attrs(attrs).into_iter().any(|attr| {
        if !attr.name.eq_ignore_ascii_case("disabled") {
            return false;
        }
        match attr.value {
            None | Some("") => true,
            Some(v) => v.eq_ignore_ascii_case("true"),
        }
    })
}

fn unescape_html_entities(raw: &str) -> Cow<'_, str> {
    if !raw.contains('&') {
        return Cow::Borrowed(raw);
    }
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let Some(rel_amp) = bytes[i..].iter().position(|&b| b == b'&') else {
            out.push_str(&raw[i..]);
            break;
        };
        let amp = i + rel_amp;
        out.push_str(&raw[i..amp]);

        let max_end = (amp + 10).min(bytes.len());
        if let Some(rel_semi) = bytes[amp + 1..max_end].iter().position(|&b| b == b';') {
            let entity = &raw[amp + 1..amp + 1 + rel_semi];
            let decoded = match entity {
                "amp" | "AMP" => Some('&'),
                "lt" | "LT" => Some('<'),
                "gt" | "GT" => Some('>'),
                "quot" | "QUOT" => Some('"'),
                "apos" | "APOS" | "#39" | "#x27" | "#X27" => Some('\''),
                "#10" | "#x0a" | "#x0A" | "#xa" | "#xA" => Some('\n'),
                "#13" | "#x0d" | "#x0D" | "#xd" | "#xD" => Some('\r'),
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                i = amp + 1 + rel_semi + 1;
                continue;
            }
        }
        out.push('&');
        i = amp + 1;
    }

    Cow::Owned(out)
}

/// Finds the closing `>` of an opening tag starting after `<tagname`, ignoring `>` inside quotes.
fn find_tag_open_end(s: &str, start: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = start;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => {
                if b == b'"' || b == b'\'' {
                    quote = Some(b);
                } else if b == b'>' {
                    return Some(i);
                }
            }
        }
        i += 1;
    }
    None
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || from + n.len() > h.len() {
        return None;
    }
    h[from..]
        .windows(n.len())
        .position(|w| w.eq_ignore_ascii_case(n))
        .map(|pos| from + pos)
}

#[derive(Debug)]
struct TagElement<'a> {
    start: usize,
    end: usize,
    attrs: &'a str,
    inner: &'a str,
}

fn find_closing_tag_span(text: &str, close_prefix: &str, from: usize) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut search_from = from;
    while let Some(close_start) = find_ascii_case_insensitive(text, close_prefix, search_from) {
        let mut cursor = close_start + close_prefix.len();
        while cursor < bytes.len()
            && matches!(bytes[cursor], b' ' | b'\t' | b'\n' | b'\r')
        {
            cursor += 1;
        }
        if bytes.get(cursor) == Some(&b'>') {
            return Some((close_start, cursor + 1));
        }
        search_from = close_start + close_prefix.len();
    }
    None
}

fn find_next_tag_element<'a>(text: &'a str, tag_name: &str, from: usize) -> Option<TagElement<'a>> {
    let open_prefix = format!("<{tag_name}");
    let close_prefix = format!("</{tag_name}");
    let mut search_from = from;

    while let Some(open_start) = find_ascii_case_insensitive(text, &open_prefix, search_from) {
        let after_name = open_start + open_prefix.len();
        let next_byte = text.as_bytes().get(after_name).copied();
        if !matches!(next_byte, Some(b'>' | b'/' | b' ' | b'\t' | b'\n' | b'\r')) {
            search_from = after_name;
            continue;
        }
        let open_end = find_tag_open_end(text, after_name)?;
        let attrs = &text[after_name..open_end];
        let trimmed_attrs = attrs.trim_end();
        if let Some(clean_attrs) = trimmed_attrs.strip_suffix('/') {
            return Some(TagElement {
                start: open_start,
                end: open_end + 1,
                attrs: clean_attrs,
                inner: "",
            });
        }
        let Some((close_start, close_end)) =
            find_closing_tag_span(text, &close_prefix, open_end + 1)
        else {
            search_from = open_end + 1;
            continue;
        };
        return Some(TagElement {
            start: open_start,
            end: close_end,
            attrs,
            inner: &text[open_end + 1..close_start],
        });
    }
    None
}

// ---------------------------------------------------------------------------
// Default button URL sanitizer (parity with `sanitizeButtonUrl` in rich-markdown.ts)
// ---------------------------------------------------------------------------

fn decode_html_entities_loop(input: &str) -> String {
    let mut prev = input.to_string();
    for _ in 0..3 {
        let next = prev
            .replace("&amp;", "&")
            .replace("&AMP;", "&")
            .replace("&quot;", "\"")
            .replace("&QUOT;", "\"")
            .replace("&#39;", "'")
            .replace("&apos;", "'")
            .replace("&APOS;", "'")
            .replace("&lt;", "<")
            .replace("&LT;", "<")
            .replace("&gt;", ">")
            .replace("&GT;", ">");
        if next == prev {
            break;
        }
        prev = next;
    }
    prev
}

fn strip_invisible_unicode(s: &str) -> String {
    s.chars()
        .filter(|&c| {
            !matches!(
                c,
                '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}' | '\u{FEFF}'
            )
        })
        .collect()
}

fn has_control_char(s: &str) -> bool {
    s.bytes().any(|b| b <= 0x1f || b == 0x7f)
}

fn is_private_or_reserved_ipv4(host: &str) -> bool {
    let mut parts = host.split('.');
    let (Some(a), Some(b), Some(c), Some(d), None) = (
        parts.next().and_then(|p| p.parse::<u16>().ok()),
        parts.next().and_then(|p| p.parse::<u16>().ok()),
        parts.next().and_then(|p| p.parse::<u16>().ok()),
        parts.next().and_then(|p| p.parse::<u16>().ok()),
        parts.next(),
    ) else {
        return false;
    };
    if a > 255 || b > 255 || c > 255 || d > 255 {
        return true;
    }
    a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || a >= 224
}

fn is_valid_public_http_hostname(hostname: &str) -> bool {
    let host = hostname.to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.starts_with('.')
        || host.ends_with('.')
        || host.contains("..")
        || !host.contains('.')
        || host.contains(':')
    {
        return false;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() == 4
        && labels
            .iter()
            .all(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_digit()))
    {
        return !is_private_or_reserved_ipv4(&host);
    }
    let tld = labels.last().copied().unwrap_or("");
    let valid_tld = (tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphabetic()))
        || (tld.starts_with("xn--")
            && tld.len() > 4
            && tld[4..]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-'));
    if !valid_tld {
        return false;
    }
    labels.iter().all(|label| {
        let bytes = label.as_bytes();
        !bytes.is_empty()
            && bytes.len() <= 63
            && bytes[0].is_ascii_alphanumeric()
            && bytes[bytes.len() - 1].is_ascii_alphanumeric()
            && bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
    })
}

fn default_sanitize_button_url(raw_url: &str) -> Option<String> {
    let decoded = decode_html_entities_loop(raw_url);
    let cleaned = strip_invisible_unicode(&decoded);
    let unescaped = cleaned.trim();
    if unescaped.is_empty() || unescaped.len() > BUTTON_URL_MAX_LEN {
        return None;
    }
    if has_control_char(unescaped) || unescaped.contains(['<', '>', '{', '}', '[', ']']) {
        return None;
    }
    let lower = unescaped.to_ascii_lowercase();
    if lower.starts_with("ton://")
        || lower.starts_with("javascript:")
        || lower.starts_with("file:")
        || lower.starts_with("data:")
        || lower.starts_with("vbscript:")
        || lower.starts_with("about:")
        || lower.starts_with("blob:")
    {
        return None;
    }
    if lower.starts_with("tg://") {
        return STRICT_TG_BUTTON_URI_RE
            .is_match(unescaped)
            .then(|| unescaped.to_string());
    }

    let candidate = if lower.starts_with("http://") || lower.starts_with("https://") {
        unescaped.to_string()
    } else if !unescaped.contains("://") && !unescaped.contains(':') {
        format!("https://{unescaped}")
    } else {
        return None;
    };

    if candidate.len() > BUTTON_URL_MAX_LEN || candidate.chars().any(char::is_whitespace) {
        return None;
    }

    let after_scheme = candidate
        .strip_prefix("https://")
        .or_else(|| candidate.strip_prefix("http://"))?;
    let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return None;
    }

    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if let Some(p) = port {
        if p.is_empty() || p == "0" || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    if !is_valid_public_http_hostname(host) {
        return None;
    }

    Some(candidate)
}

// ---------------------------------------------------------------------------
// Button extraction & cleaning
// ---------------------------------------------------------------------------

#[inline]
fn contains_ascii_ci(haystack: &str, needle: &str) -> bool {
    let n = needle.as_bytes();
    if n.is_empty() {
        return true;
    }
    haystack
        .as_bytes()
        .windows(n.len())
        .any(|w| w.eq_ignore_ascii_case(n))
}

fn mask_html_tag_blocks(text: &str, tag_name: &str, blocks: &mut Vec<String>) -> Option<String> {
    let mut out = String::new();
    let mut pos = 0usize;
    let mut last_copy = 0usize;
    while let Some(el) = find_next_tag_element(text, tag_name, pos) {
        if out.is_empty() {
            out.reserve(text.len());
        }
        out.push_str(&text[last_copy..el.start]);
        let idx = blocks.len();
        blocks.push(text[el.start..el.end].to_string());
        out.push_str("\u{E000}CPCODE");
        out.push_str(&idx.to_string());
        out.push('\u{E001}');
        pos = el.end;
        last_copy = el.end;
    }
    if last_copy == 0 {
        return None;
    }
    out.push_str(&text[last_copy..]);
    Some(out)
}

fn mask_fenced_and_inline_code(text: &str) -> (Cow<'_, str>, Vec<String>) {
    let has_tick = text.contains('`');
    let has_tilde = text.contains("~~~");
    let has_pre = contains_ascii_ci(text, "<pre");
    let has_code = contains_ascii_ci(text, "<code");
    if !has_tick && !has_tilde && !has_pre && !has_code {
        return (Cow::Borrowed(text), Vec::new());
    }

    let mut stashed = String::with_capacity(text.len());
    let mut blocks: Vec<String> = Vec::new();
    let mut cursor = 0usize;

    // 1. Stash fenced code blocks (` ``` ` / `~~~`), consuming unclosed fences to EOF.
    while let Some(span) = find_next_fence(text, cursor, false, true) {
        stashed.push_str(&text[cursor..span.start]);
        let idx = blocks.len();
        blocks.push(text[span.start..span.end].to_string());
        stashed.push_str("\u{E000}CPCODE");
        stashed.push_str(&idx.to_string());
        stashed.push('\u{E001}');
        cursor = span.end;
    }
    stashed.push_str(&text[cursor..]);

    // 2. Stash HTML <pre>...</pre> and <code>...</code> blocks outside fenced code.
    if has_pre && contains_ascii_ci(&stashed, "<pre") {
        if let Some(masked) = mask_html_tag_blocks(&stashed, "pre", &mut blocks) {
            stashed = masked;
        }
    }
    if has_code && contains_ascii_ci(&stashed, "<code") {
        if let Some(masked) = mask_html_tag_blocks(&stashed, "code", &mut blocks) {
            stashed = masked;
        }
    }

    if !has_tick || !stashed.contains('`') {
        if blocks.is_empty() {
            return (Cow::Borrowed(text), blocks);
        }
        return (Cow::Owned(stashed), blocks);
    }

    // 3. Stash CommonMark multi-backtick inline code spans on the remaining text
    let bytes = stashed.as_bytes();
    let len = bytes.len();
    let mut out = String::new();
    let mut last_copy = 0usize;
    let mut i = 0usize;
    while i < len {
        if bytes[i] == b'`' {
            let mut k = 0usize;
            while i + k < len && bytes[i + k] == b'`' {
                k += 1;
            }
            let line_end = bytes[i + k..]
                .iter()
                .position(|&b| b == b'\n' || b == b'\r')
                .map_or(len, |p| i + k + p);
            let mut pos = i + k;
            let mut close_end = None;
            while pos < line_end {
                if bytes[pos] == b'`' {
                    let mut m = 0usize;
                    while pos + m < line_end && bytes[pos + m] == b'`' {
                        m += 1;
                    }
                    if m == k {
                        close_end = Some(pos + m);
                        break;
                    }
                    pos += m;
                } else {
                    pos += 1;
                }
            }
            if let Some(end) = close_end {
                if end > i + 2 * k {
                    if out.is_empty() {
                        out.reserve(len);
                    }
                    out.push_str(&stashed[last_copy..i]);
                    let idx = blocks.len();
                    blocks.push(stashed[i..end].to_string());
                    out.push_str("\u{E000}CPCODE");
                    out.push_str(&idx.to_string());
                    out.push('\u{E001}');
                    i = end;
                    last_copy = end;
                    continue;
                }
            }
            i += k;
            continue;
        }
        i += 1;
    }
    if last_copy == 0 {
        if blocks.is_empty() {
            return (Cow::Borrowed(text), blocks);
        }
        return (Cow::Owned(stashed), blocks);
    }
    out.push_str(&stashed[last_copy..]);
    (Cow::Owned(out), blocks)
}

fn restore_masked_code_pass(text: &str, blocks: &[String]) -> (String, bool) {
    const PREFIX: &str = "\u{E000}CPCODE";
    const SUFFIX: char = '\u{E001}';
    let mut out = String::with_capacity(text.len() + blocks.iter().map(String::len).sum::<usize>());
    let mut cursor = 0usize;
    let mut nested = false;

    while let Some(rel) = text[cursor..].find(PREFIX) {
        let start = cursor + rel;
        let digits_start = start + PREFIX.len();
        if let Some(end_rel) = text[digits_start..].find(SUFFIX) {
            let digits_end = digits_start + end_rel;
            let digits = &text[digits_start..digits_end];
            if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(idx) = digits.parse::<usize>() {
                    if let Some(block) = blocks.get(idx) {
                        out.push_str(&text[cursor..start]);
                        if block.contains(PREFIX) {
                            nested = true;
                        }
                        out.push_str(block);
                        cursor = digits_end + SUFFIX.len_utf8();
                        continue;
                    }
                }
            }
        }
        let next = start + PREFIX.len();
        out.push_str(&text[cursor..next]);
        cursor = next;
    }
    out.push_str(&text[cursor..]);
    (out, nested)
}

fn restore_masked_code(mut text: String, blocks: &[String]) -> String {
    if blocks.is_empty() || !text.contains('\u{E000}') {
        return text;
    }
    // Single-pass in the common case; loops only if a masked block itself wraps an earlier placeholder.
    for _ in 0..3 {
        let (next, nested) = restore_masked_code_pass(&text, blocks);
        text = next;
        if !nested {
            break;
        }
    }
    text
}

fn strip_rich_buttons_outside_code(text: &str) -> String {
    if !contains_ascii_ci(text, "<tg-button") {
        return text.trim().to_string();
    }

    let (stashed, code_blocks) = mask_fenced_and_inline_code(text);
    if !contains_ascii_ci(stashed.as_ref(), "<tg-button") {
        return text.trim().to_string();
    }

    // Remove <tg-button-row>...</tg-button-row>
    let mut without_rows = String::with_capacity(stashed.len());
    let mut pos = 0usize;
    while let Some(row) = find_next_tag_element(stashed.as_ref(), "tg-button-row", pos) {
        without_rows.push_str(&stashed[pos..row.start]);
        pos = row.end;
    }
    without_rows.push_str(&stashed[pos..]);

    // Remove standalone <tg-button>...</tg-button>
    let mut without_btns = String::with_capacity(without_rows.len());
    let mut pos = 0usize;
    while let Some(btn) = find_next_tag_element(&without_rows, "tg-button", pos) {
        without_btns.push_str(&without_rows[pos..btn.start]);
        pos = btn.end;
    }
    without_btns.push_str(&without_rows[pos..]);

    let collapsed = MULTI_NEWLINE_RE
        .replace_all(&without_btns, "\n\n")
        .into_owned();
    restore_masked_code(collapsed, &code_blocks)
        .trim()
        .to_string()
}

fn parse_single_tg_button(
    attrs: &str,
    label_raw: &str,
    seen_copy_texts: &mut HashSet<String>,
    sanitize_url_fn: &dyn Fn(&str) -> Option<String>,
) -> Option<InlineKeyboardButton> {
    let label = HTML_TAG_STRIP_RE
        .replace_all(label_raw, "")
        .trim()
        .to_string();
    if label.is_empty() {
        return None;
    }

    let get_attr = |name: &str| -> Option<String> {
        read_tag_attr(attrs, name).map(|v| unescape_html_entities(v).into_owned())
    };

    let btn_type = get_attr("type").unwrap_or_default().to_ascii_lowercase();
    let style = match get_attr("style")
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "primary" => Some("primary".to_string()),
        "success" => Some("success".to_string()),
        "danger" => Some("danger".to_string()),
        _ => None,
    };

    let raw_url = get_attr("url").or_else(|| get_attr("href"));
    let copy_text = get_attr("text").or_else(|| get_attr("copy_text"));
    let callback_data = get_attr("data").or_else(|| get_attr("callback_data"));
    let is_disabled = btn_type == "disabled" || has_disabled_attr(attrs);
    let icon_custom_emoji_id = get_attr("icon-custom-emoji-id")
        .or_else(|| get_attr("icon_custom_emoji_id"))
        .or_else(|| get_attr("emoji_id"))
        .map(|s| s.trim().to_string())
        .filter(|s| (5..=25).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()));

    if is_disabled {
        return Some(InlineKeyboardButton {
            text: label,
            url: None,
            callback_data: None,
            copy_text: None,
            disabled: Some(DisabledPayload {}),
            style,
            icon_custom_emoji_id,
        });
    }

    if btn_type == "url" || raw_url.is_some() {
        let url = raw_url.and_then(|u| sanitize_url_fn(&u))?;
        return Some(InlineKeyboardButton {
            text: label,
            url: Some(url),
            callback_data: None,
            copy_text: None,
            disabled: None,
            style,
            icon_custom_emoji_id,
        });
    }

    if btn_type == "copy_text" || copy_text.is_some() {
        let copy = copy_text?;
        if copy.is_empty() || copy.chars().count() > MAX_TELEGRAM_COPY_TEXT_LENGTH {
            return None;
        }
        seen_copy_texts.insert(copy.clone());
        return Some(InlineKeyboardButton {
            text: label,
            url: None,
            callback_data: None,
            copy_text: Some(CopyTextPayload { text: copy }),
            disabled: None,
            style,
            icon_custom_emoji_id,
        });
    }

    if btn_type == "callback_data" || callback_data.is_some() {
        let cb = callback_data?;
        if cb.is_empty() || cb.len() > MAX_CALLBACK_DATA_BYTES {
            return None;
        }
        return Some(InlineKeyboardButton {
            text: label,
            url: None,
            callback_data: Some(cb),
            copy_text: None,
            disabled: None,
            style,
            icon_custom_emoji_id,
        });
    }

    None
}

/// Extracts explicit Bot API 10.3 `<tg-button-row>` / `<tg-button>` tags and automatic code/shell
/// copy buttons into Telegram `InlineKeyboardButton` rows, using the built-in URL sanitizer.
pub fn extract_rich_and_copy_buttons_as_inline_keyboard(
    text: &str,
    is_fa: bool,
) -> ExtractedButtonsResult {
    extract_rich_and_copy_buttons_as_inline_keyboard_with_url_sanitizer(
        text,
        is_fa,
        default_sanitize_button_url,
    )
}

/// Decoupled variant of [`extract_rich_and_copy_buttons_as_inline_keyboard`] accepting a custom
/// button URL sanitizer (e.g. `super::url::sanitize_button_url`).
pub fn extract_rich_and_copy_buttons_as_inline_keyboard_with_url_sanitizer(
    text: &str,
    is_fa: bool,
    sanitize_url_fn: impl Fn(&str) -> Option<String>,
) -> ExtractedButtonsResult {
    extract_rich_and_copy_buttons_inner(text, is_fa, &sanitize_url_fn)
}

fn extract_rich_and_copy_buttons_inner(
    text: &str,
    is_fa: bool,
    sanitize_url_fn: &dyn Fn(&str) -> Option<String>,
) -> ExtractedButtonsResult {
    if text.is_empty() {
        return ExtractedButtonsResult {
            cleaned_text: String::new(),
            inline_keyboard: Vec::new(),
        };
    }

    let mut rows: Vec<Vec<InlineKeyboardButton>> = Vec::new();
    let mut seen_copy_texts: HashSet<String> = HashSet::new();

    // 1. Parse explicit <tg-button-row>...</tg-button-row> and standalone <tg-button>
    // outside fenced code blocks and inline backtick code spans.
    if contains_ascii_ci(text, "<tg-button") {
        let (masked, _) = mask_fenced_and_inline_code(text);
        if contains_ascii_ci(masked.as_ref(), "<tg-button") {
            let mut without_rows = String::with_capacity(masked.len());
            let mut pos = 0usize;

            while let Some(row_el) = find_next_tag_element(masked.as_ref(), "tg-button-row", pos) {
                without_rows.push_str(&masked[pos..row_el.start]);
                let mut current_row = Vec::new();
                let mut btn_pos = 0usize;
                while let Some(btn_el) = find_next_tag_element(row_el.inner, "tg-button", btn_pos) {
                    if let Some(btn) = parse_single_tg_button(
                        btn_el.attrs,
                        btn_el.inner,
                        &mut seen_copy_texts,
                        sanitize_url_fn,
                    ) {
                        current_row.push(btn);
                    }
                    btn_pos = btn_el.end;
                }
                if !current_row.is_empty() {
                    current_row.truncate(8);
                    rows.push(current_row);
                }
                pos = row_el.end;
            }
            without_rows.push_str(&masked[pos..]);

            if contains_ascii_ci(&without_rows, "<tg-button") {
                let mut standalone_row = Vec::new();
                let mut btn_pos = 0usize;
                while let Some(btn_el) = find_next_tag_element(&without_rows, "tg-button", btn_pos)
                {
                    if let Some(btn) = parse_single_tg_button(
                        btn_el.attrs,
                        btn_el.inner,
                        &mut seen_copy_texts,
                        sanitize_url_fn,
                    ) {
                        standalone_row.push(btn);
                    }
                    btn_pos = btn_el.end;
                }
                if !standalone_row.is_empty() {
                    standalone_row.truncate(8);
                    rows.push(standalone_row);
                }
            }
        }
    }

    // 2. Append automatic code & shell command copy buttons
    let code_items = extract_code_and_command_copy_items(text, is_fa);
    let mut auto_copy_buttons: Vec<InlineKeyboardButton> = Vec::new();
    let mut label_counts: HashMap<String, usize> = HashMap::new();

    for item in code_items {
        let clipped = item.clean_copy_text;
        if clipped.is_empty()
            || clipped.chars().count() > MAX_TELEGRAM_COPY_TEXT_LENGTH
            || !seen_copy_texts.insert(clipped.clone())
        {
            continue;
        }
        let count = label_counts.entry(item.copy_label.clone()).or_insert(0);
        *count += 1;
        let numbered_label = if *count == 1 {
            item.copy_label
        } else {
            format!("{} #{}", item.copy_label, *count)
        };
        auto_copy_buttons.push(InlineKeyboardButton {
            text: numbered_label,
            url: None,
            callback_data: None,
            copy_text: Some(CopyTextPayload { text: clipped }),
            disabled: None,
            style: None,
            icon_custom_emoji_id: None,
        });
    }

    let mut iter = auto_copy_buttons.into_iter();
    while let Some(b1) = iter.next() {
        match iter.next() {
            Some(b2) if b1.text.chars().count() <= 24 && b2.text.chars().count() <= 24 => {
                rows.push(vec![b1, b2]);
            }
            Some(b2) => {
                rows.push(vec![b1]);
                rows.push(vec![b2]);
            }
            None => rows.push(vec![b1]),
        }
    }

    ExtractedButtonsResult {
        cleaned_text: strip_rich_buttons_outside_code(text),
        inline_keyboard: rows,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_command_detection_and_prompt_stripping() {
        assert!(is_standalone_shell_command("bun run dev"));
        assert!(is_standalone_shell_command("$ git status"));
        assert!(is_standalone_shell_command("`sudo pacman -Syu`"));
        assert!(is_standalone_shell_command("# systemctl restart nginx"));
        assert!(!is_standalone_shell_command(
            "This is a long explanation of bash commands"
        ));
        assert!(!is_standalone_shell_command(""));
        assert!(!is_standalone_shell_command(&format!(
            "echo {}",
            "a".repeat(605)
        )));

        assert_eq!(
            strip_shell_prompts("$ bun install\n❯ bun check\n>>> print(1)"),
            "bun install\nbun check\nprint(1)"
        );
        assert_eq!(
            strip_shell_prompts("  $ echo hi\r\n  ❯ ls -la\r\n"),
            "echo hi\nls -la"
        );
        assert_eq!(strip_shell_prompts("$HOME/bin/run"), "$HOME/bin/run");
    }

    #[test]
    fn language_detection_aliases_and_heuristics() {
        assert_eq!(
            detect_code_language_and_label("const x = 1;", Some("ts")).canonical_lang,
            "typescript"
        );
        assert_eq!(
            detect_code_language_and_label("print(1)", Some("language-py")).canonical_lang,
            "python"
        );
        assert_eq!(
            detect_code_language_and_label("fn main() {}", Some("rs")).canonical_lang,
            "rust"
        );
        assert_eq!(
            detect_code_language_and_label("int main() {}", Some("c++")).canonical_lang,
            "c++"
        );
        assert_eq!(
            detect_code_language_and_label("Console.WriteLine();", Some("c#")).canonical_lang,
            "c#"
        );
        let sh = detect_code_language_and_label("$ echo hi", Some("sh"));
        assert_eq!(sh.canonical_lang, "bash");
        assert!(sh.is_shell);
        assert_eq!(sh.copy_text, "echo hi");
        assert_eq!(sh.copy_label_fa, "◈ کپی کد Shell");
        assert_eq!(sh.copy_label_en, "◈ Copy Shell");

        // Heuristics on untagged code
        assert_eq!(
            detect_code_language_and_label("#!/usr/bin/env python3\nprint('hi')", None)
                .canonical_lang,
            "python"
        );
        assert_eq!(
            detect_code_language_and_label("FROM alpine:3.20\nRUN apk add curl", None)
                .canonical_lang,
            "dockerfile"
        );
        assert_eq!(
            detect_code_language_and_label("pub fn hello() { println!(\"hi\"); }", None)
                .canonical_lang,
            "rust"
        );
        assert_eq!(
            detect_code_language_and_label("SELECT id, name FROM users WHERE active = 1;", None)
                .canonical_lang,
            "sql"
        );
        assert_eq!(
            detect_code_language_and_label(r#"{"name": "bot", "ok": true}"#, None).canonical_lang,
            "json"
        );
        assert_eq!(
            detect_code_language_and_label("host: localhost\nport: 8080\n", None).canonical_lang,
            "yaml"
        );
        assert_eq!(
            detect_code_language_and_label("interface User { id: string; }", None).canonical_lang,
            "typescript"
        );
        assert_eq!(
            detect_code_language_and_label("docker compose up -d", None).canonical_lang,
            "bash"
        );
    }

    #[test]
    fn extract_code_and_command_copy_items_deduplicates_and_caps_at_six() {
        let md = "```py\nprint('hello')\n```\n\nRun `git status` or:\n$ cargo test\n";
        let items = extract_code_and_command_copy_items(md, false);
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].lang, "python");
        assert_eq!(items[0].copy_label, "◈ Copy Python");
        assert_eq!(items[1].clean_copy_text, "git status");
        assert_eq!(items[2].clean_copy_text, "cargo test");

        // Verify camelCase JSON shape
        let json = serde_json::to_value(&items[0]).expect("serialize");
        assert_eq!(json["lang"], "python");
        assert_eq!(json["copyLabel"], "◈ Copy Python");
        assert_eq!(json["cleanCopyText"], "print('hello')");
    }

    #[test]
    fn inject_rich_code_copy_buttons_respects_limit_and_existing_rows() {
        let short = "```ts\nconst x = 1;\n```";
        let injected = inject_rich_code_copy_buttons(short, true);
        assert!(injected.contains(r#"<tg-button-row><tg-button type="copy_text" text="const x = 1;">◈ کپی کد TypeScript</tg-button></tg-button-row>"#));

        // Does not double-inject when <tg-button-row already follows
        let once_again = inject_rich_code_copy_buttons(&injected, true);
        assert_eq!(once_again.matches("<tg-button-row>").count(), 1);

        // Rejects copy button when > 250 chars
        let long_body = format!("const x = {};", "'a'".repeat(130));
        assert!(long_body.len() > MAX_TELEGRAM_COPY_TEXT_LENGTH);
        let long_md = format!("```ts\n{long_body}\n```");
        let long_out = inject_rich_code_copy_buttons(&long_md, true);
        assert!(!long_out.contains("<tg-button"));
        assert!(long_out.contains(&long_body));

        // Auto-populates untagged fence language
        let untagged = "```\nfn main() {}\n```";
        let tagged = inject_rich_code_copy_buttons(untagged, false);
        assert!(tagged.starts_with("```rust\n"));
    }

    #[test]
    fn tg_button_row_parsing_emoji_disabled_and_quote_aware_attrs() {
        let raw = concat!(
            "Intro text\n",
            "<tg-button-row>",
            r#"<tg-button type="disabled" style="primary" icon-custom-emoji-id="54321">قفل موقت</tg-button>"#,
            r#"<tg-button type="url" url="https://example.com/a?x=1&amp;y=2" icon_custom_emoji_id="99999">Open</tg-button>"#,
            r#"<tg-button type="copy_text" text="a > b &quot;ok&quot;">Copy Expr</tg-button>"#,
            "</tg-button-row>"
        );
        let res = extract_rich_and_copy_buttons_as_inline_keyboard(raw, true);
        assert_eq!(res.cleaned_text, "Intro text");
        assert_eq!(res.inline_keyboard.len(), 1);
        assert_eq!(res.inline_keyboard[0].len(), 3);

        let b0 = &res.inline_keyboard[0][0];
        assert_eq!(b0.text, "قفل موقت");
        assert_eq!(b0.disabled, Some(DisabledPayload {}));
        assert_eq!(b0.style.as_deref(), Some("primary"));
        assert_eq!(b0.icon_custom_emoji_id.as_deref(), Some("54321"));

        let b1 = &res.inline_keyboard[0][1];
        assert_eq!(b1.url.as_deref(), Some("https://example.com/a?x=1&y=2"));
        assert_eq!(b1.icon_custom_emoji_id.as_deref(), Some("99999"));

        let b2 = &res.inline_keyboard[0][2];
        assert_eq!(
            b2.copy_text.as_ref().map(|c| c.text.as_str()),
            Some(r#"a > b "ok""#)
        );

        let json = serde_json::to_value(&res).expect("serialize");
        assert_eq!(json["cleanedText"], "Intro text");
        assert!(json["inlineKeyboard"].is_array());
    }

    #[test]
    fn callback_data_utf8_64_byte_enforcement_rejects_oversized() {
        // 64 ASCII bytes -> accepted
        let ok_ascii = "a".repeat(64);
        // 65 ASCII bytes -> rejected
        let bad_ascii = "a".repeat(65);
        // 32 Persian chars = 64 UTF-8 bytes -> accepted
        let ok_utf8 = "س".repeat(32);
        assert_eq!(ok_utf8.len(), 64);
        // 33 Persian chars = 66 UTF-8 bytes -> rejected even though char count < 64
        let bad_utf8 = "س".repeat(33);
        assert_eq!(bad_utf8.len(), 66);

        let raw = format!(
            concat!(
                "<tg-button-row>",
                r#"<tg-button type="callback_data" data="{ok_ascii}">OK1</tg-button>"#,
                r#"<tg-button type="callback_data" data="{bad_ascii}">BAD1</tg-button>"#,
                r#"<tg-button type="callback_data" data="{ok_utf8}">OK2</tg-button>"#,
                r#"<tg-button type="callback_data" data="{bad_utf8}">BAD2</tg-button>"#,
                "</tg-button-row>"
            ),
            ok_ascii = ok_ascii,
            bad_ascii = bad_ascii,
            ok_utf8 = ok_utf8,
            bad_utf8 = bad_utf8
        );

        let res = extract_rich_and_copy_buttons_as_inline_keyboard(&raw, true);
        assert_eq!(res.inline_keyboard.len(), 1);
        assert_eq!(res.inline_keyboard[0].len(), 2);
        assert_eq!(res.inline_keyboard[0][0].text, "OK1");
        assert_eq!(res.inline_keyboard[0][1].text, "OK2");
    }

    #[test]
    fn custom_url_sanitizer_closure_is_respected() {
        let raw = r#"<tg-button-row><tg-button type="url" url="http://127.0.0.1/admin">Bad</tg-button><tg-button type="url" url="https://allowed.example/ok">Good</tg-button></tg-button-row>"#;
        let res =
            extract_rich_and_copy_buttons_as_inline_keyboard_with_url_sanitizer(raw, false, |u| {
                u.starts_with("https://allowed.example/")
                    .then(|| u.to_string())
            });
        assert_eq!(res.inline_keyboard.len(), 1);
        assert_eq!(res.inline_keyboard[0].len(), 1);
        assert_eq!(res.inline_keyboard[0][0].text, "Good");
    }

    #[test]
    fn self_closing_tg_button_and_emoji_id_validation() {
        let raw = concat!(
            r#"<tg-button-row>"#,
            r#"<tg-button style="link" />"#,
            r#"<tg-button type="callback_data" data="ok" icon-custom-emoji-id="5368324170671202286">Valid</tg-button>"#,
            r#"<tg-button type="callback_data" data="bad_emoji" icon-custom-emoji-id="abc">BadEmoji</tg-button>"#,
            r#"</tg-button-row>"#
        );
        let res = extract_rich_and_copy_buttons_as_inline_keyboard(raw, false);
        assert_eq!(res.inline_keyboard.len(), 1);
        assert_eq!(res.inline_keyboard[0].len(), 2);
        assert_eq!(
            res.inline_keyboard[0][0].icon_custom_emoji_id.as_deref(),
            Some("5368324170671202286")
        );
        assert_eq!(res.inline_keyboard[0][1].icon_custom_emoji_id, None);
    }

    #[test]
    fn commonmark_fence_stress_inline_four_backtick_and_tilde_nesting() {
        let md = concat!(
            "اینلاین: ` ```xml ` و ادامه\n\n",
            "````markdown\n",
            "```rust\n",
            "fn main() { println!(\"hi\"); }\n",
            "```\n",
            "````\n\n",
            "~~~python\n",
            "print(\"```\")\n",
            "~~~\n\n",
            "```ts`bad\n",
            "not a fence\n",
        );

        let injected = inject_rich_code_copy_buttons(md, true);
        // Inline ` ```xml ` and fake ```ts`bad must NOT be treated as fences
        assert!(injected.contains("اینلاین: ` ```xml ` و ادامه"));
        assert!(injected.contains("```ts`bad\nnot a fence"));
        // 4-backtick outer fence must be preserved as ```` (not downgraded to ```)
        assert!(
            injected.contains("````markdown\n```rust\nfn main() { println!(\"hi\"); }\n```\n````")
        );
        // Only 2 real fences (4-backtick markdown + tilde python), so 2 copy button rows
        assert_eq!(injected.matches("<tg-button-row>").count(), 2);
        // Inner ```rust block must NOT have a button row injected inside the outer 4-backtick block
        assert!(injected.contains("```\n````\n\n<tg-button-row>"));
        assert!(!injected.contains("\n```\n\n<tg-button-row>"));
    }

    #[test]
    fn buttons_inside_inline_and_fenced_code_are_not_extracted_or_stripped() {
        let md = concat!(
            "Docs: `<tg-button type=\"url\" url=\"https://example.com\">InlineDoc</tg-button>`\n\n",
            "```html\n",
            "<tg-button-row><tg-button type=\"url\" url=\"https://example.com\">FencedDoc</tg-button></tg-button-row>\n",
            "```\n\n",
            "<tg-button-row><tg-button type=\"url\" url=\"https://rust-lang.org\">RealBtn</tg-button></tg-button-row>"
        );
        let res = extract_rich_and_copy_buttons_as_inline_keyboard(md, false);
        // Only the real URL button (plus auto-copy for the html code fence) should be extracted
        let url_labels: Vec<&str> = res
            .inline_keyboard
            .iter()
            .flatten()
            .filter(|b| b.url.is_some())
            .map(|b| b.text.as_str())
            .collect();
        assert_eq!(url_labels, vec!["RealBtn"]);
        assert!(
            res.cleaned_text.contains(
                "`<tg-button type=\"url\" url=\"https://example.com\">InlineDoc</tg-button>`"
            ),
            "inline code button was stripped: {}",
            res.cleaned_text
        );
        assert!(
            res.cleaned_text.contains("FencedDoc"),
            "fenced code button was stripped: {}",
            res.cleaned_text
        );
        assert!(!res.cleaned_text.contains("RealBtn"));
    }
}
