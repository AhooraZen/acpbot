use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Instant, UNIX_EPOCH};

const INDEX_ROOT_DIRS: &[&str] = &["src", "crates", "scripts", "tests"];
const MAX_WALK_DEPTH: usize = 12;
const MAX_WALK_FILES: usize = 2000;
const INDEX_TTL_SECS: u64 = 60;

static TS_DECL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(export\s+)?(?:default\s+)?(?:async\s+)?(function|class|interface|type|const|enum)\s+([A-Za-z0-9_$]+)").unwrap()
});
static RS_DECL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(pub(?:\([^)]+\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|type|const)\s+([A-Za-z0-9_]+)").unwrap()
});
static OUTLINE_TS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(function|class|interface|type|const|let|enum)\s+([A-Za-z0-9_$]+)").unwrap()
});
static CALL_IDENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b([A-Za-z_$][A-Za-z0-9_$]{2,})\s*\(").unwrap());
static SENSITIVE_RE: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"(?i)(^|[/\\])\.env",
        r"(?i)(bot|msg)\.db(-wal|-shm)?$",
        r"(?i)\.sqlite(-wal|-shm)?$",
        r"(?i)(^|[/\\])\.(git|ssh)([/\\]|$)",
        r"(?i)(^|[/\\])(id_rsa|id_ed25519|id_ecdsa|authorized_keys|known_hosts)",
        r"(?i)\.(pem|key|pfx|p12|crt|cert)$",
        r"(?i)(^|[/\\])(credentials|service-account[\w-]*|token[\w-]*)\.json$",
        r"(?i)(^|[/\\])cookies([.\-_][\w-]+)?\.txt$",
        r"(?i)(^|[/\\])\.cookies",
    ]
    .into_iter()
    .map(|p| Regex::new(p).unwrap())
    .collect()
});

const IGNORED_CALLEES: &[&str] = &[
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "return",
    "sizeof",
    "typeof",
    "await",
    "new",
    "function",
    "Array",
    "Object",
    "String",
    "Number",
    "Boolean",
    "Promise",
    "Map",
    "Set",
    "Error",
    "RegExp",
    "Date",
    "Math",
    "JSON",
    "Buffer",
    "console",
    "expect",
    "describe",
    "test",
    "it",
    "beforeEach",
    "afterEach",
    "beforeAll",
    "afterAll",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedSymbolNode {
    pub name: String,
    pub kind: String,
    pub file: String,
    pub start_line: usize,
    pub end_line: usize,
    pub signature: String,
    pub exported: bool,
    pub callees: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineSymbol {
    pub name: String,
    pub kind: String,
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Clone)]
struct CachedFileGraph {
    mtime_nanos: u128,
    symbols: Vec<IndexedSymbolNode>,
}

#[derive(Clone)]
struct CallerRef {
    caller: String,
    file: String,
    line: usize,
}

#[derive(Default)]
struct BaseGraphState {
    files: HashMap<String, CachedFileGraph>,
    reverse_callers: HashMap<String, Vec<CallerRef>>,
    by_name: HashMap<String, Vec<IndexedSymbolNode>>,
    last_indexed: Option<Instant>,
}

static GRAPH_CACHE: LazyLock<Mutex<HashMap<PathBuf, BaseGraphState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn is_sensitive(rel: &str) -> bool {
    SENSITIVE_RE.iter().any(|re| re.is_match(rel))
}

fn is_code_ext(name: &str) -> bool {
    name.ends_with(".ts") || name.ends_with(".tsx") || name.ends_with(".rs")
}

fn mtime_nanos(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos())
}

fn count_code_braces(line: &str, in_block_comment: &mut bool) -> (i32, bool) {
    let bytes = line.as_bytes();
    let (mut delta, mut has_open, mut i) = (0i32, false, 0usize);
    let mut quote: Option<u8> = None;

    while i < bytes.len() {
        let (ch, next) = (bytes[i], bytes.get(i + 1).copied());
        if *in_block_comment {
            if ch == b'*' && next == Some(b'/') {
                *in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if let Some(q) = quote {
            if ch == b'\\' {
                i += 2;
                continue;
            }
            if ch == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == b'/' && next == Some(b'/') {
            break;
        }
        if ch == b'/' && next == Some(b'*') {
            *in_block_comment = true;
            i += 2;
            continue;
        }
        if matches!(ch, b'\'' | b'"' | b'`') {
            quote = Some(ch);
            i += 1;
            continue;
        }
        if ch == b'{' {
            delta += 1;
            has_open = true;
        } else if ch == b'}' {
            delta -= 1;
        }
        i += 1;
    }
    (delta, has_open)
}

fn find_block_end(lines: &[&str], start_idx: usize) -> usize {
    let mut in_comment = false;
    let (_, init_open) = count_code_braces(lines[start_idx], &mut in_comment);
    if init_open {
        let mut depth = 0i32;
        let mut state = false;
        for (j, line) in lines.iter().enumerate().skip(start_idx) {
            depth += count_code_braces(line, &mut state).0;
            if depth <= 0 {
                return j + 1;
            }
        }
        return start_idx + 1;
    }
    let mut hdr_state = false;
    let scan_end = (start_idx + 25).min(lines.len());
    for (j, line) in lines.iter().enumerate().take(scan_end).skip(start_idx) {
        let (d, open) = count_code_braces(line, &mut hdr_state);
        if open {
            let mut depth = d;
            if depth <= 0 {
                return j + 1;
            }
            for (k, next_line) in lines.iter().enumerate().skip(j + 1) {
                depth += count_code_braces(next_line, &mut hdr_state).0;
                if depth <= 0 {
                    return k + 1;
                }
            }
            return start_idx + 1;
        }
        if line.contains(';') {
            return j + 1;
        }
    }
    start_idx + 1
}

fn parse_file_symbols(rel: &str, raw: &str) -> Vec<IndexedSymbolNode> {
    let is_rust = rel.ends_with(".rs");
    let lines: Vec<&str> = raw.split('\n').collect();
    let ignored: HashSet<&str> = IGNORED_CALLEES.iter().copied().collect();
    let mut syms = Vec::new();

    for (i, &line) in lines.iter().enumerate() {
        let caps = if is_rust {
            RS_DECL_RE.captures(line)
        } else {
            TS_DECL_RE.captures(line)
        };
        let Some(caps) = caps else { continue };
        let name = caps[3].to_string();
        if name.len() < 2 {
            continue;
        }
        let start_line = i + 1;
        let end_line = find_block_end(&lines, i);
        let body = lines[i..end_line.min(i + 250)].join("\n");
        let mut seen = HashSet::new();
        let mut callees = Vec::new();
        for cm in CALL_IDENT_RE.captures_iter(&body) {
            let c = &cm[1];
            if c != name && !ignored.contains(c) && seen.insert(c.to_string()) {
                callees.push(c.to_string());
                if callees.len() >= 25 {
                    break;
                }
            }
        }
        let sig: String = line
            .trim()
            .trim_end_matches('{')
            .trim_end()
            .chars()
            .take(110)
            .collect();
        syms.push(IndexedSymbolNode {
            name,
            kind: caps[2].to_string(),
            file: rel.to_string(),
            start_line,
            end_line,
            signature: sig,
            exported: caps.get(1).is_some(),
            callees,
        });
    }
    syms
}

pub fn outline_file_symbols(rel: &str, raw: &str) -> Vec<OutlineSymbol> {
    let is_rust = rel.ends_with(".rs");
    let lines: Vec<&str> = raw.split('\n').collect();
    let mut out = Vec::new();
    for (i, &line) in lines.iter().enumerate() {
        let caps = if is_rust {
            RS_DECL_RE.captures(line)
        } else {
            OUTLINE_TS_RE.captures(line)
        };
        let Some(caps) = caps else { continue };
        let (kind_i, name_i) = if is_rust { (2, 3) } else { (1, 2) };
        out.push(OutlineSymbol {
            name: caps[name_i].to_string(),
            kind: caps[kind_i].to_string(),
            start_line: i + 1,
            end_line: find_block_end(&lines, i),
        });
    }
    out
}

fn rebuild_derived(state: &mut BaseGraphState) {
    state.reverse_callers.clear();
    state.by_name.clear();
    for fg in state.files.values() {
        for sym in &fg.symbols {
            state
                .by_name
                .entry(sym.name.to_ascii_lowercase())
                .or_default()
                .push(sym.clone());
            for callee in &sym.callees {
                let bucket = state.reverse_callers.entry(callee.clone()).or_default();
                if bucket.len() < 20 {
                    bucket.push(CallerRef {
                        caller: sym.name.clone(),
                        file: sym.file.clone(),
                        line: sym.start_line,
                    });
                }
            }
        }
    }
}

fn walk_repo_files(base: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for root in INDEX_ROOT_DIRS {
        let root_path = base.join(root);
        if fs::symlink_metadata(&root_path)
            .map_or(true, |m| m.file_type().is_symlink() || !m.is_dir())
        {
            continue;
        }
        let mut stack = vec![(root_path, 0usize)];
        while let Some((dir, depth)) = stack.pop() {
            if out.len() >= MAX_WALK_FILES {
                break;
            }
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                if out.len() >= MAX_WALK_FILES {
                    break;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if matches!(name.as_str(), "node_modules" | ".git" | "target" | "dist") {
                    continue;
                }
                let full = entry.path();
                let rel = full
                    .strip_prefix(base)
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_default();
                if is_sensitive(&rel) {
                    continue;
                }
                let Ok(meta) = fs::symlink_metadata(&full) else {
                    continue;
                };
                if meta.file_type().is_symlink() {
                    continue;
                }
                if meta.is_dir() && depth < MAX_WALK_DEPTH {
                    stack.push((full, depth + 1));
                } else if meta.is_file() && is_code_ext(&name) {
                    out.push(rel);
                }
            }
        }
    }
    out
}

fn ensure_indexed(state: &mut BaseGraphState, base: &Path) -> (usize, usize) {
    if state
        .last_indexed
        .is_some_and(|t| t.elapsed().as_secs() < INDEX_TTL_SECS)
        && !state.reverse_callers.is_empty()
    {
        let total = state.files.values().map(|f| f.symbols.len()).sum();
        return (state.files.len(), total);
    }
    let rels = walk_repo_files(base);
    let mut seen = HashSet::with_capacity(rels.len());
    let (mut dirty, mut total) = (false, 0usize);

    for rel in rels {
        let full = base.join(&rel);
        let Ok(meta) = fs::symlink_metadata(&full) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        let mt = mtime_nanos(&meta);
        seen.insert(rel.clone());
        if let Some(cached) = state.files.get(&rel).filter(|c| c.mtime_nanos == mt) {
            total += cached.symbols.len();
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&full) {
            let symbols = parse_file_symbols(&rel, &raw);
            total += symbols.len();
            state.files.insert(
                rel,
                CachedFileGraph {
                    mtime_nanos: mt,
                    symbols,
                },
            );
            dirty = true;
        }
    }
    let before = state.files.len();
    state.files.retain(|k, _| seen.contains(k));
    if dirty || state.files.len() != before || state.reverse_callers.is_empty() {
        rebuild_derived(state);
    }
    state.last_indexed = Some(Instant::now());
    (seen.len(), total)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum CodeGraphRequest {
    Outline {
        file_path: String,
        content: String,
    },
    EnsureIndexed {
        base_dir: String,
    },
    Invalidate {
        #[serde(default)]
        base_dir: Option<String>,
        #[serde(default)]
        changed_rel_path: Option<String>,
    },
    Search {
        query: String,
        #[serde(default)]
        include_pattern: Option<String>,
        #[serde(default)]
        max_results: Option<usize>,
        base_dir: String,
    },
    Snippet {
        symbol_name: String,
        #[serde(default)]
        preferred_path: Option<String>,
        base_dir: String,
        #[serde(default)]
        max_lines: Option<usize>,
    },
}

pub fn execute_code_graph_json(req_json: &str) -> Result<String, String> {
    let req: CodeGraphRequest =
        serde_json::from_str(req_json).map_err(|e| format!("Invalid code_graph JSON: {e}"))?;
    match req {
        CodeGraphRequest::Outline { file_path, content } => {
            serde_json::to_string(&outline_file_symbols(&file_path, &content))
        }
        CodeGraphRequest::EnsureIndexed { base_dir } => {
            let base = fs::canonicalize(&base_dir).unwrap_or_else(|_| PathBuf::from(&base_dir));
            let mut cache = GRAPH_CACHE.lock().map_err(|e| e.to_string())?;
            let state = cache.entry(base.clone()).or_default();
            let (files_indexed, total_symbols) = ensure_indexed(state, &base);
            serde_json::to_string(&serde_json::json!({ "filesIndexed": files_indexed, "totalSymbols": total_symbols }))
        }
        CodeGraphRequest::Invalidate { base_dir, changed_rel_path } => {
            let mut cache = GRAPH_CACHE.lock().map_err(|e| e.to_string())?;
            match base_dir {
                None => { cache.clear(); }
                Some(b) => {
                    let base = fs::canonicalize(&b).unwrap_or_else(|_| PathBuf::from(&b));
                    if let Some(state) = cache.get_mut(&base) {
                        if let Some(rel_raw) = changed_rel_path.filter(|_| state.last_indexed.is_some_and(|t| t.elapsed().as_secs() < INDEX_TTL_SECS)) {
                            let rel = rel_raw.trim_start_matches(['.', '/', '\\']).replace('\\', "/");
                            let full = base.join(&rel);
                            if let Ok(meta) = fs::symlink_metadata(&full) {
                                if meta.is_file() && !meta.file_type().is_symlink() && is_code_ext(&rel) {
                                    if let Ok(raw) = fs::read_to_string(&full) {
                                        let symbols = parse_file_symbols(&rel, &raw);
                                        state.files.insert(rel, CachedFileGraph { mtime_nanos: mtime_nanos(&meta), symbols });
                                        rebuild_derived(state);
                                        return Ok(r#"{"ok":true}"#.into());
                                    }
                                }
                            } else if state.files.remove(&rel).is_some() {
                                rebuild_derived(state);
                                return Ok(r#"{"ok":true}"#.into());
                            }
                        }
                        state.last_indexed = None;
                    }
                }
            }
            Ok(r#"{"ok":true}"#.into())
        }
        CodeGraphRequest::Search { query, include_pattern, max_results, base_dir } => {
            let base = fs::canonicalize(&base_dir).unwrap_or_else(|_| PathBuf::from(&base_dir));
            let mut cache = GRAPH_CACHE.lock().map_err(|e| e.to_string())?;
            let state = cache.entry(base.clone()).or_default();
            ensure_indexed(state, &base);
            let q = query.trim().to_ascii_lowercase();
            let max = max_results.unwrap_or(10);
            let glob = include_pattern.as_deref().map(|g| g.trim_start_matches('*').to_ascii_lowercase());
            let mut matched: Vec<(i32, &IndexedSymbolNode)> = Vec::new();
            for (file, fg) in &state.files {
                if glob.as_deref().is_some_and(|g| !file.to_ascii_lowercase().contains(g)) { continue; }
                for sym in &fg.symbols {
                    let ln = sym.name.to_ascii_lowercase();
                    let s = if ln == q { 100 + i32::from(sym.exported) * 10 } else if ln.starts_with(&q) { 75 + i32::from(sym.exported) * 10 } else if ln.contains(&q) { 50 + i32::from(sym.exported) * 5 } else { continue };
                    matched.push((s, sym));
                }
            }
            matched.sort_by_key(|a| std::cmp::Reverse(a.0));
            let symbols: Vec<_> = matched.into_iter().take(max).map(|(_, n)| serde_json::json!({
                "name": n.name, "kind": n.kind, "location": format!("{}:{}-{}", n.file, n.start_line, n.end_line),
                "signature": n.signature, "callersCount": state.reverse_callers.get(&n.name).map_or(0, Vec::len),
                "callees": n.callees.iter().take(5).collect::<Vec<_>>()
            })).collect();
            let callers: Vec<_> = state.reverse_callers.get(query.trim()).map(|v| v.iter().take(8).map(|c| serde_json::json!({
                "caller": c.caller, "location": format!("{}:{}", c.file, c.line)
            })).collect()).unwrap_or_default();
            serde_json::to_string(&serde_json::json!({ "symbols": symbols, "callersOfExactMatch": callers }))
        }
        CodeGraphRequest::Snippet { symbol_name, preferred_path, base_dir, max_lines } => {
            let base = fs::canonicalize(&base_dir).unwrap_or_else(|_| PathBuf::from(&base_dir));
            let mut cache = GRAPH_CACHE.lock().map_err(|e| e.to_string())?;
            let state = cache.entry(base.clone()).or_default();
            ensure_indexed(state, &base);
            let clean = symbol_name.trim();
            let cands = state.by_name.get(&clean.to_ascii_lowercase()).map(Vec::as_slice).unwrap_or(&[]);
            fn pick<'a>(pool: &[&'a IndexedSymbolNode], clean: &str) -> Option<&'a IndexedSymbolNode> {
                pool.iter().copied().find(|s| s.name == clean).or_else(|| pool.first().copied())
            }
            let all_refs: Vec<&IndexedSymbolNode> = cands.iter().collect();
            let best = match preferred_path.as_deref() {
                Some(pref) => {
                    let filt: Vec<&IndexedSymbolNode> = cands.iter().filter(|s| s.file.contains(pref)).collect();
                    pick(&filt, clean).or_else(|| pick(&all_refs, clean))
                }
                None => pick(&all_refs, clean),
            };
            let Some(sym) = best else { return Ok(r#"{"found":false}"#.into()); };
            let Ok(raw) = fs::read_to_string(base.join(&sym.file)) else { return Ok(r#"{"found":false}"#.into()); };
            let lines: Vec<&str> = raw.split('\n').collect();
            let cap_end = sym.end_line.min(sym.start_line + max_lines.unwrap_or(100).max(10) - 1);
            let mut slice_lines: Vec<String> = lines[sym.start_line.saturating_sub(1)..cap_end.min(lines.len())].iter().enumerate().map(|(idx, l)| format!("{}: {l}", sym.start_line + idx)).collect();
            if cap_end < sym.end_line {
                slice_lines.push(format!("...[{} more lines; use start_line={}..end_line={}]", sym.end_line - cap_end, cap_end + 1, sym.end_line));
            }
            let callers: Vec<_> = state.reverse_callers.get(&sym.name).map(|v| v.iter().take(6).map(|c| serde_json::json!({
                "caller": c.caller, "file": c.file, "line": c.line
            })).collect()).unwrap_or_default();
            serde_json::to_string(&serde_json::json!({ "found": true, "symbol": sym, "callers": callers, "code": slice_lines.join("\n") }))
        }
    }
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ts_and_rust_symbols_and_braces() {
        let ts = "export async function greet(name: string) {\n  let msg = `{`;\n  return helper(name);\n}\n";
        let syms = parse_file_symbols("src/test.ts", ts);
        assert_eq!(syms.len(), 1);
        assert_eq!(syms[0].name, "greet");
        assert_eq!((syms[0].start_line, syms[0].end_line), (1, 4));
        assert!(syms[0].callees.contains(&"helper".to_string()));
        assert_eq!(outline_file_symbols("src/test.ts", ts).len(), 2);
    }
}
