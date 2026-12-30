use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const SAFE_CAP_MARGIN: u64 = 80 * 1024 * 1024; // 80 MiB ceiling below memory.max
pub const BUFFER_MARGIN: u64 = 100 * 1024 * 1024; // 100 MiB safety margin for decision helper
pub const MIN_INACTIVE_FILE: u64 = 150 * 1024 * 1024; // 150 MiB threshold for legacy decision helper
pub const MIN_TARGET_ALLOC: u64 = 50 * 1024 * 1024; // 50 MiB minimum balloon threshold
pub const DEFAULT_MEMORY_MAX: u64 = 1_000_000_000; // 1 GB fallback limit
pub const PAGE_SIZE: usize = 4096;
const BALLOON_STEP_BYTES: usize = 32 * 1024 * 1024; // 32 MiB stepped mmap chunks
const MAX_TOTAL_BALLOON_BYTES: usize = 1536 * 1024 * 1024; // 1.5 GiB absolute ceiling
pub const DEFAULT_CACHE_BUST_DIRS: &[&str] = &["/tmp", "/app", "/root", "/var", "/usr"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReclaimerReport {
    pub status: String,
    pub inactive_file: u64,
    pub active_file: u64,
    pub file: u64,
    pub slab_reclaimable: u64,
    pub total_cache: u64,
    pub memory_current: u64,
    pub anon: u64,
    pub memory_max: u64,
    pub target_alloc: u64,
    pub touched_balloon_bytes: u64,
    pub fadvise_files_scanned: u64,
    pub fadvise_files_evicted: u64,
    pub fadvise_bytes_hinted: u64,
    pub cgroup_reclaim_succeeded: bool,
    pub malloc_trimmed: bool,
}

#[derive(Debug)]
pub enum ReclaimerError {
    Io(std::io::Error),
    Parse(String),
}

impl std::fmt::Display for ReclaimerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(e) => write!(f, "I/O error: {e}"),
            Self::Parse(msg) => write!(f, "Parse error: {msg}"),
        }
    }
}

impl std::error::Error for ReclaimerError {}

impl From<std::io::Error> for ReclaimerError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}

#[cfg(target_os = "linux")]
extern "C" {
    fn open(pathname: *const std::ffi::c_char, flags: std::ffi::c_int, ...) -> std::ffi::c_int;
    fn close(fd: std::ffi::c_int) -> std::ffi::c_int;
    fn posix_fadvise(
        fd: std::ffi::c_int,
        offset: std::ffi::c_long,
        len: std::ffi::c_long,
        advice: std::ffi::c_int,
    ) -> std::ffi::c_int;
    fn mmap(
        addr: *mut std::ffi::c_void,
        length: usize,
        prot: std::ffi::c_int,
        flags: std::ffi::c_int,
        fd: std::ffi::c_int,
        offset: std::ffi::c_long,
    ) -> *mut std::ffi::c_void;
    fn munmap(addr: *mut std::ffi::c_void, length: usize) -> std::ffi::c_int;
    fn madvise(
        addr: *mut std::ffi::c_void,
        length: usize,
        advice: std::ffi::c_int,
    ) -> std::ffi::c_int;
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
extern "C" {
    fn malloc_trim(pad: usize) -> std::ffi::c_int;
}

#[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
const O_NOFOLLOW_LINUX: std::ffi::c_int = 0o100000;
#[cfg(all(
    target_os = "linux",
    not(any(target_arch = "aarch64", target_arch = "arm"))
))]
const O_NOFOLLOW_LINUX: std::ffi::c_int = 0o400000;
#[cfg(target_os = "linux")]
const O_RDONLY_NONBLOCK_NOFOLLOW_CLOEXEC: std::ffi::c_int = 0o4000 | O_NOFOLLOW_LINUX | 0o2000000;
#[cfg(target_os = "linux")]
const POSIX_FADV_DONTNEED: std::ffi::c_int = 4;
#[cfg(target_os = "linux")]
const PROT_READ_WRITE: std::ffi::c_int = 0x1 | 0x2;
#[cfg(target_os = "linux")]
const MAP_PRIVATE_ANONYMOUS: std::ffi::c_int = 0x02 | 0x20;
#[cfg(target_os = "linux")]
const MADV_DONTNEED: std::ffi::c_int = 4;

#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn run_malloc_trim() -> bool {
    // SAFETY: `malloc_trim(0)` is a glibc extension that safely trims free heap pages.
    unsafe { malloc_trim(0) == 1 }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn run_malloc_trim() -> bool {
    false
}

#[cfg(target_os = "linux")]
#[inline]
fn ends_with_ignore_ascii_case(haystack: &str, suffix: &str) -> bool {
    let h = haystack.as_bytes();
    let s = suffix.as_bytes();
    h.len() >= s.len() && h[h.len() - s.len()..].eq_ignore_ascii_case(s)
}

#[cfg(target_os = "linux")]
#[inline]
fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return true;
    }
    h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n))
}

#[cfg(target_os = "linux")]
fn is_sqlite_db_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(std::ffi::OsStr::to_str) else {
        return false;
    };
    ends_with_ignore_ascii_case(name, ".db")
        || ends_with_ignore_ascii_case(name, ".db-wal")
        || ends_with_ignore_ascii_case(name, ".db-shm")
        || ends_with_ignore_ascii_case(name, ".sqlite")
        || ends_with_ignore_ascii_case(name, ".sqlite-wal")
        || ends_with_ignore_ascii_case(name, ".sqlite-shm")
        || contains_ignore_ascii_case(name, ".db.backup-")
}

/// Drops clean kernel page cache for a single regular file using `posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED)`.
#[cfg(target_os = "linux")]
pub fn evict_file_page_cache(path: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    if is_sqlite_db_path(path) {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let file_size = meta.len();
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    unsafe {
        let fd = open(c_path.as_ptr(), O_RDONLY_NONBLOCK_NOFOLLOW_CLOEXEC);
        if fd < 0 {
            return None;
        }
        let rc = posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED);
        let _ = close(fd);
        if rc == 0 {
            Some(file_size)
        } else {
            None
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub fn evict_file_page_cache(_path: &Path) -> Option<u64> {
    None
}

/// Recursively walks target directories and evicts clean file pages from the Linux kernel page cache.
pub fn evict_paths_page_cache<P: AsRef<Path>>(roots: &[P], max_files: usize) -> (u64, u64, u64) {
    let mut files_scanned = 0u64;
    let mut files_evicted = 0u64;
    let mut bytes_hinted = 0u64;

    let mut stack: Vec<PathBuf> = roots.iter().map(|p| p.as_ref().to_path_buf()).collect();

    while let Some(dir) = stack.pop() {
        if files_scanned as usize >= max_files {
            break;
        }
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_file() {
            files_scanned += 1;
            if let Some(sz) = evict_file_page_cache(&dir) {
                files_evicted += 1;
                bytes_hinted = bytes_hinted.saturating_add(sz);
            }
            continue;
        }
        if !meta.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if files_scanned as usize >= max_files {
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                if let Some(s) = path.to_str() {
                    if s.starts_with("/proc")
                        || s.starts_with("/sys")
                        || s.starts_with("/dev")
                        || s.starts_with("/run")
                        || s.ends_with("/.git")
                        || s.ends_with("/node_modules")
                    {
                        continue;
                    }
                }
                stack.push(path);
            } else if ft.is_file() {
                files_scanned += 1;
                if let Some(sz) = evict_file_page_cache(&path) {
                    files_evicted += 1;
                    bytes_hinted = bytes_hinted.saturating_add(sz);
                }
            }
        }
    }

    (files_scanned, files_evicted, bytes_hinted)
}

#[derive(Debug, Default, Clone, Copy)]
pub struct DetailedStat {
    pub anon: Option<u64>,
    pub inactive_file: Option<u64>,
    pub active_file: u64,
    pub file: u64,
    pub shmem: u64,
    pub slab_reclaimable: u64,
}

pub fn parse_memory_stat_detailed(content: &str) -> DetailedStat {
    let mut ds = DetailedStat::default();

    for line in content.lines() {
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let Some(val_str) = parts.next() else {
            continue;
        };
        // Also support `/proc/meminfo` format like `Active(anon): 98076 kB`
        let clean_key = key.trim_end_matches(':');
        let Ok(raw_val) = val_str.parse::<u64>() else {
            continue;
        };
        let is_kb = parts
            .next()
            .map(|u| u.eq_ignore_ascii_case("kB"))
            .unwrap_or(false);
        let val = if is_kb {
            raw_val.saturating_mul(1024)
        } else {
            raw_val
        };

        match clean_key {
            "anon" => ds.anon = Some(val),
            "inactive_file" => ds.inactive_file = Some(val),
            "active_file" | "total_active_file" | "Active(file)" => ds.active_file = val,
            "file" | "total_cache" | "Cached" => ds.file = val,
            "shmem" | "total_shmem" | "Shmem" => ds.shmem = val,
            "slab_reclaimable" | "SReclaimable" => ds.slab_reclaimable = val,
            "rss" | "total_rss" | "Active(anon)" if ds.anon.is_none() => ds.anon = Some(val),
            "total_inactive_file" | "Inactive(file)" if ds.inactive_file.is_none() => {
                ds.inactive_file = Some(val)
            }
            _ => {}
        }
    }

    ds
}

#[cfg(test)]
pub fn parse_memory_stat(content: &str) -> (Option<u64>, Option<u64>) {
    let ds = parse_memory_stat_detailed(content);
    (ds.anon, ds.inactive_file)
}

pub fn calculate_reclaim_decision(memory_max: u64, anon: u64, inactive_file: u64) -> (String, u64) {
    let safe_cap = memory_max.saturating_sub(SAFE_CAP_MARGIN);
    let buffer = BUFFER_MARGIN;
    let available_headroom = safe_cap.saturating_sub(anon.saturating_add(buffer));
    let target_alloc = available_headroom
        .min(inactive_file)
        .min(MAX_TOTAL_BALLOON_BYTES as u64);

    if inactive_file < MIN_INACTIVE_FILE {
        ("skipped_low_cache".to_string(), target_alloc)
    } else if target_alloc < MIN_TARGET_ALLOC {
        ("skipped_low_headroom".to_string(), target_alloc)
    } else {
        ("reclaimed".to_string(), target_alloc)
    }
}

/// Computes aggressive balloon allocation size leaving an 80 MiB ceiling + anon (`(memory_max - 80 MiB) - anon`).
pub fn compute_aggressive_balloon_target(
    memory_max: u64,
    anon: u64,
    shmem: u64,
    total_cache: u64,
) -> usize {
    let safe_cap = memory_max.saturating_sub(SAFE_CAP_MARGIN);
    let pinned_anon = anon.saturating_add(shmem);
    if safe_cap <= pinned_anon || total_cache < 4 * 1024 * 1024 {
        return 0;
    }
    let max_budget = safe_cap.saturating_sub(pinned_anon);
    let desired = max_budget.min(total_cache.saturating_add(16 * 1024 * 1024));
    usize::try_from(desired)
        .unwrap_or(usize::MAX)
        .min(MAX_TOTAL_BALLOON_BYTES)
}

pub fn read_memory_stat_from_paths<P: AsRef<Path>>(paths: &[P]) -> Result<String, ReclaimerError> {
    for path in paths {
        if let Ok(content) = fs::read_to_string(path) {
            if !content.trim().is_empty() {
                return Ok(content);
            }
        }
    }
    // Fallback to /proc/meminfo on cgroup v1 / gVisor containers that omit memory.stat
    if paths.len() >= 2 {
        if let Ok(meminfo) = fs::read_to_string("/proc/meminfo") {
            return Ok(meminfo);
        }
    }
    Err(ReclaimerError::Parse(
        "Failed to read cgroup memory.stat from known paths".to_string(),
    ))
}

pub fn read_memory_max_from_paths<P: AsRef<Path>>(paths: &[P]) -> u64 {
    for path in paths {
        if let Ok(content) = fs::read_to_string(path) {
            let trimmed = content.trim();
            if trimmed != "max" {
                if let Ok(val) = trimmed.parse::<u64>() {
                    if val > 0 && val < 128 * 1024 * 1024 * 1024 {
                        return val;
                    }
                }
            }
        }
    }
    DEFAULT_MEMORY_MAX
}

pub fn read_memory_current() -> u64 {
    for p in [
        "/sys/fs/cgroup/memory.current",
        "/sys/fs/cgroup/memory/memory.usage_in_bytes",
    ] {
        if let Ok(raw) = fs::read_to_string(p) {
            if let Ok(v) = raw.trim().parse::<u64>() {
                return v;
            }
        }
    }
    0
}

fn try_cgroup_v2_memory_reclaim(bytes_to_reclaim: u64) -> bool {
    if bytes_to_reclaim == 0 {
        return false;
    }
    let p = Path::new("/sys/fs/cgroup/memory.reclaim");
    if !p.exists() {
        return false;
    }
    fs::write(p, format!("{bytes_to_reclaim}\n")).is_ok()
}

/// RAII guard for an anonymous `mmap` region so unwinding on panic never leaks mapped memory.
#[cfg(target_os = "linux")]
struct MmapGuard {
    ptr: *mut std::ffi::c_void,
    len: usize,
}

#[cfg(target_os = "linux")]
impl MmapGuard {
    fn map_anonymous(len: usize) -> Option<Self> {
        if len == 0 {
            return None;
        }
        // SAFETY: Anonymous private mapping with fd = -1 and offset = 0 does not alias existing memory.
        let ptr = unsafe {
            mmap(
                std::ptr::null_mut(),
                len,
                PROT_READ_WRITE,
                MAP_PRIVATE_ANONYMOUS,
                -1,
                0,
            )
        };
        if ptr.is_null() || ptr == usize::MAX as *mut std::ffi::c_void {
            return None;
        }
        Some(Self { ptr, len })
    }

    #[inline]
    fn as_mut_bytes(&mut self) -> *mut u8 {
        self.ptr as *mut u8
    }
}

#[cfg(target_os = "linux")]
impl Drop for MmapGuard {
    fn drop(&mut self) {
        // SAFETY: `self.ptr` was returned by `mmap` with length `self.len` and is unmapped exactly once here.
        unsafe {
            let _ = madvise(self.ptr, self.len, MADV_DONTNEED);
            let _ = munmap(self.ptr, self.len);
        }
    }
}

/// Allocates stepped anonymous `mmap` chunks up to `target_bytes`, touches every 4KB page
/// with `write_volatile` + `black_box` to force kernel page-cache reclamation, then immediately
/// releases via `MmapGuard`'s `Drop` (`madvise(MADV_DONTNEED)` + `munmap`).
#[cfg(target_os = "linux")]
fn run_stepped_balloon(target_bytes: usize) -> u64 {
    if target_bytes < PAGE_SIZE {
        return 0;
    }

    let mut chunks: Vec<MmapGuard> = Vec::new();
    let mut touched = 0u64;
    let mut remaining = target_bytes.min(MAX_TOTAL_BALLOON_BYTES);

    while remaining >= PAGE_SIZE {
        let step = remaining.min(BALLOON_STEP_BYTES);
        let Some(mut guard) = MmapGuard::map_anonymous(step) else {
            break;
        };
        let byte_ptr = guard.as_mut_bytes();
        // SAFETY: `guard` owns a valid writable `mmap` region of `step` bytes (`step >= PAGE_SIZE`).
        unsafe {
            let mut offset = 0usize;
            while offset < step {
                std::ptr::write_volatile(byte_ptr.add(offset), 0xA5);
                offset += PAGE_SIZE;
            }
            std::ptr::write_volatile(byte_ptr.add(step - 1), 0x5A);
            std::hint::black_box(byte_ptr);
        }
        chunks.push(guard);
        touched += step as u64;
        remaining = remaining.saturating_sub(step);
    }

    drop(chunks);
    touched
}

#[cfg(not(target_os = "linux"))]
fn run_stepped_balloon(_target_bytes: usize) -> u64 {
    0
}

pub fn reclaim_page_cache_with_paths<P: AsRef<Path>>(
    stat_paths: &[P],
    max_paths: &[P],
) -> Result<ReclaimerReport, ReclaimerError> {
    let stat_content = read_memory_stat_from_paths(stat_paths)?;
    let ds = parse_memory_stat_detailed(&stat_content);

    let anon = match ds.anon {
        Some(a) => a,
        None => return Err(ReclaimerError::Parse("Missing anon memory metric".into())),
    };
    let inactive_file = match ds.inactive_file {
        Some(f) => f,
        None => {
            return Err(ReclaimerError::Parse(
                "Missing inactive_file memory metric".into(),
            ))
        }
    };

    let memory_max = read_memory_max_from_paths(max_paths);
    let memory_current = read_memory_current();
    let stat_cache = ds
        .file
        .max(ds.active_file.saturating_add(inactive_file))
        .saturating_add(ds.slab_reclaimable);
    let implied_cache = memory_current.saturating_sub(anon);
    let total_cache = stat_cache.max(implied_cache);

    // Stage 1: Proactive cgroup v2 memory.reclaim
    let cgroup_reclaim_succeeded = try_cgroup_v2_memory_reclaim(total_cache);

    // Stage 2: Native posix_fadvise(POSIX_FADV_DONTNEED) path cache buster
    let (fadvise_files_scanned, fadvise_files_evicted, fadvise_bytes_hinted) =
        evict_paths_page_cache(&["/tmp", "/app"], 10_000);

    // Stage 3: Stepped anonymous memory balloon up to (memory.max - 80 MiB) - anon
    let (mut status, mut target_alloc) =
        calculate_reclaim_decision(memory_max, anon, inactive_file);
    let aggressive_target =
        compute_aggressive_balloon_target(memory_max, anon, ds.shmem, total_cache);

    let mut touched_balloon_bytes = 0u64;
    if status == "reclaimed" {
        let balloon_sz = usize::try_from(target_alloc)
            .unwrap_or(usize::MAX)
            .max(aggressive_target)
            .min(MAX_TOTAL_BALLOON_BYTES);
        touched_balloon_bytes = run_stepped_balloon(balloon_sz);
    } else if aggressive_target >= MIN_TARGET_ALLOC as usize {
        touched_balloon_bytes = run_stepped_balloon(aggressive_target);
        if touched_balloon_bytes > 0 {
            status = "reclaimed".to_string();
            target_alloc = touched_balloon_bytes;
        }
    }

    // Stage 4: glibc malloc_trim(0)
    let malloc_trimmed = run_malloc_trim();

    Ok(ReclaimerReport {
        status,
        inactive_file,
        active_file: ds.active_file,
        file: ds.file,
        slab_reclaimable: ds.slab_reclaimable,
        total_cache,
        memory_current,
        anon,
        memory_max,
        target_alloc,
        touched_balloon_bytes,
        fadvise_files_scanned,
        fadvise_files_evicted,
        fadvise_bytes_hinted,
        cgroup_reclaim_succeeded,
        malloc_trimmed,
    })
}

pub fn reclaim_page_cache() -> Result<ReclaimerReport, ReclaimerError> {
    let stat_paths = [
        "/sys/fs/cgroup/memory.stat",
        "/sys/fs/cgroup/memory/memory.stat",
    ];
    let max_paths = [
        "/sys/fs/cgroup/memory.max",
        "/sys/fs/cgroup/memory/memory.limit_in_bytes",
    ];
    reclaim_page_cache_with_paths(&stat_paths, &max_paths)
}

#[allow(non_snake_case, dead_code)]
pub fn reclaim_CGROUP_page_cache() -> String {
    match reclaim_page_cache() {
        Ok(report) => serde_json::to_string(&report)
            .unwrap_or_else(|_| r#"{"status":"reclaimed"}"#.to_string()),
        Err(e) => serde_json::to_string(&serde_json::json!({
            "status": "error",
            "error": e.to_string(),
        }))
        .unwrap_or_else(|_| r#"{"status":"error","error":"serialization_failed"}"#.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_memory_stat_cgroup_v2() {
        let content = "anon 104857600\nfile 209715200\ninactive_file 157286400\n";
        let (anon, inactive_file) = parse_memory_stat(content);
        assert_eq!(anon, Some(104857600));
        assert_eq!(inactive_file, Some(157286400));
    }

    #[test]
    fn test_parse_memory_stat_cgroup_v1() {
        let content = "total_rss 104857600\ntotal_inactive_file 157286400\n";
        let (anon, inactive_file) = parse_memory_stat(content);
        assert_eq!(anon, Some(104857600));
        assert_eq!(inactive_file, Some(157286400));
    }

    #[test]
    fn test_calculate_reclaim_skipped_low_cache() {
        let (status, target) =
            calculate_reclaim_decision(1_000_000_000, 200 * 1024 * 1024, 100 * 1024 * 1024);
        assert_eq!(status, "skipped_low_cache");
        assert_eq!(target, 100 * 1024 * 1024);
    }

    #[test]
    fn test_calculate_reclaim_skipped_low_headroom() {
        let (status, target) =
            calculate_reclaim_decision(1024 * 1024 * 1024, 800 * 1024 * 1024, 200 * 1024 * 1024);
        assert_eq!(status, "skipped_low_headroom");
        assert_eq!(target, 44 * 1024 * 1024);
    }

    #[test]
    fn test_calculate_reclaim_success() {
        let (status, target) =
            calculate_reclaim_decision(1_000_000_000, 300 * 1024 * 1024, 250 * 1024 * 1024);
        assert_eq!(status, "reclaimed");
        assert_eq!(target, 250 * 1024 * 1024);
    }

    #[test]
    fn test_compute_aggressive_balloon_target_respects_80mb_ceiling_plus_anon() {
        // 512 MiB max - 80 MiB ceiling = 432 MiB safe cap.
        // anon = 180 MiB -> max budget = 252 MiB.
        // total_cache = 240 MiB (+ 16 MiB margin = 256 MiB) -> min(252 MiB, 256 MiB) = 252 MiB.
        let target = compute_aggressive_balloon_target(
            512 * 1024 * 1024,
            180 * 1024 * 1024,
            0,
            240 * 1024 * 1024,
        );
        assert_eq!(target, 252 * 1024 * 1024);
    }

    #[test]
    fn test_balloon_targets_capped_at_1_5_gib_and_kb_saturates() {
        let ten_gib = 10u64 * 1024 * 1024 * 1024;
        let (status, target) =
            calculate_reclaim_decision(ten_gib, 100 * 1024 * 1024, 5 * 1024 * 1024 * 1024);
        assert_eq!(status, "reclaimed");
        assert_eq!(target, MAX_TOTAL_BALLOON_BYTES as u64);

        let agg = compute_aggressive_balloon_target(
            ten_gib,
            100 * 1024 * 1024,
            0,
            5 * 1024 * 1024 * 1024,
        );
        assert_eq!(agg, MAX_TOTAL_BALLOON_BYTES);

        // Saturating multiplication on extreme kB value does not panic/overflow
        let ds = parse_memory_stat_detailed(&format!("Cached: {} kB\n", u64::MAX));
        assert_eq!(ds.file, u64::MAX);
    }
}
