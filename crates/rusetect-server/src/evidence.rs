//! Evidence uploads (docs/EVIDENCE_UPLOADS.md): an analyst uploads a PDF, PNG, JPEG or UTF-8 text/CSV file; the server
//! decides its type from magic bytes only, names it by the SHA-256 of its content, encrypts it at rest (AES-256-GCM,
//! RUSETECT_UPLOAD_KEY) and deletes it after RUSETECT_UPLOAD_TTL_DAYS. Storage is a [`BlobStore`]: a directory
//! (RUSETECT_UPLOAD_DIR, standalone or Docker), Cloudflare R2 (RUSETECT_UPLOAD_STORE=r2, files up to 25 MB) or Redis with
//! a TTL (RUSETECT_UPLOAD_STORE=redis, files up to 4 MB). A file over 4 MB is sent in parts and read back in ranges,
//! because Vercel caps request and response bodies at 4.5 MB. With no storage, uploads answer `503 {"evidence": "not_configured"}`; with storage but no valid key they are
//! refused. The server never renders or parses an upload here; only extraction (`evidence_extract.rs`) reads PDF text.
use crate::live::Durable;
use crate::s3::S3;
use crate::{header, ApiError, AppRef, PyJson};
use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use aes_gcm::Aes256Gcm;
use axum::body::Body;
use axum::extract::{FromRequest, Multipart, Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use rusetect::security::{analyst_for, allowed, Analyst};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

pub const UPLOAD_DIR: &str = "RUSETECT_UPLOAD_DIR";
pub const UPLOAD_STORE: &str = "RUSETECT_UPLOAD_STORE";
pub const UPLOAD_KEY: &str = "RUSETECT_UPLOAD_KEY";
pub const UPLOAD_TTL_DAYS: &str = "RUSETECT_UPLOAD_TTL_DAYS";
pub const DEFAULT_TTL_DAYS: u64 = 90;
/// Endpoint, bucket, access key id and secret of [`R2Store`], all needed.
pub const R2_VARS: [&str; 4] = ["RUSETECT_R2_ENDPOINT", "RUSETECT_R2_BUCKET", "RUSETECT_R2_ACCESS_KEY_ID", "RUSETECT_R2_SECRET_ACCESS_KEY"];
/// `1` lets uploaded content reach AI providers; anything else keeps it here (see [`ai_uploads`]).
pub const AI_UPLOADS: &str = "RUSETECT_AI_EVIDENCE_UPLOADS";
/// Largest upload on the filesystem backend.
pub const FS_MAX: usize = 8 * 1024 * 1024;
/// Largest upload on the Redis backend (Vercel caps a request body at 4.5 MB).
pub const REDIS_MAX: usize = 4 * 1024 * 1024;
/// Largest upload on Cloudflare R2.
pub const R2_MAX: usize = 25 * 1024 * 1024;
/// Largest part of a file sent in parts, and largest answer on Vercel, which caps both bodies at 4.5 MB.
pub const PART_MAX: usize = 4 * 1024 * 1024;
/// How long the parts of an unfinished upload are kept.
pub const PART_TTL: Duration = Duration::from_secs(86_400);
/// The upload route's body limit: the largest file sent in one request plus room for multipart headers; the handler
/// applies the backend's.
pub const ROUTE_LIMIT: usize = FS_MAX + 64 * 1024;
/// What every upload and extraction is labelled: never a verified record.
pub const LABEL: &str = "extracted_unverified";

/// Where encrypted blobs live. Names are `{sha256}.bin`, `{sha256}.meta` and, for a part of an unfinished upload,
/// `{sha256}.{uploader hash}.{number}.part`, checked before they reach a backend and kept for [`life`].
pub trait BlobStore: Send + Sync {
    fn put(&self, name: &str, data: &[u8]) -> io::Result<()>;
    /// None when absent or expired
    fn get(&self, name: &str) -> io::Result<Option<Vec<u8>>>;
    /// Whether `name` is present and unexpired, without reading it
    fn exists(&self, name: &str) -> io::Result<bool>;
    /// whether something was deleted
    fn delete(&self, name: &str) -> io::Result<bool>;
    /// Record that the case `case` (a hash of its id) has the stored file `sha`, `at` (ms since 1970). One atomic write
    /// per link, so concurrent uploads cannot lose each other's; links live at least as long as the file.
    fn link(&self, sha: &str, case: Option<&str>, at: i64) -> io::Result<()>;
    /// (sha256, link time) of every link of a case. The file may be gone: see [`Uploads::for_case`].
    fn links(&self, case: &str) -> io::Result<Vec<(String, i64)>>;
    /// Delete every link to a file.
    fn unlink(&self, sha: &str) -> io::Result<()>;
    /// Delete what has expired (run on every upload); a backend that expires entries itself does nothing.
    fn sweep(&self) -> usize {
        0
    }
}

/// How long a blob is kept: a part a day, everything else the retention.
fn life(name: &str, ttl: Duration) -> Duration {
    if name.ends_with(".part") { ttl.min(PART_TTL) } else { ttl }
}

/// The hash stands for the uploader, so nobody's parts are completed by or mixed with another's.
fn part_name(sha: &str, uploader: &str, n: usize) -> String {
    format!("{sha}.{}.{n}.part", hex::encode(Sha256::digest(uploader.as_bytes())))
}

/// A directory; a file older than the TTL (by modification time) is deleted on access and by [`BlobStore::sweep`], which
/// runs at start-up and on every upload and touches only the store's own names (`{sha256}.bin`, `{sha256}.meta`, parts, the
/// case links `{sha256}.{case hash}.link` holding the link time, and their `.{sha256}.*` temporary files). A missing directory is created 0700; an existing one keeps its permissions.
pub struct FsStore {
    dir: PathBuf,
    ttl: Duration,
}

impl FsStore {
    pub fn new(dir: PathBuf, ttl: Duration) -> io::Result<FsStore> {
        let mut b = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
        b.recursive(true).create(&dir)?;
        let s = FsStore { dir, ttl };
        s.sweep();
        Ok(s)
    }

    fn expired(&self, p: &std::path::Path) -> bool {
        let age = std::fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| SystemTime::now().duration_since(t).ok());
        age.is_some_and(|a| a >= life(&p.to_string_lossy(), self.ttl))
    }
}

/// (file, case hash) of a link's name, `{sha256}.{case hash}.link`.
fn link_name(n: &str) -> Option<(&str, &str)> {
    n.strip_suffix(".link")?.split_once('.').filter(|(sha, case)| is_sha(sha) && is_sha(case))
}

/// Whether a directory entry is one the store wrote: `{sha256}.bin`, `{sha256}.meta`, a case link, a part or a
/// `.{sha256}.*` temporary file.
fn ours(n: &str) -> bool {
    let tmp = n.strip_prefix('.').and_then(|r| r.split_once('.')).is_some_and(|(s, _)| is_sha(s));
    let part = matches!(n.split('.').collect::<Vec<_>>()[..], [s, u, i, "part"] if is_sha(s) && is_sha(u) && i.parse::<usize>().is_ok());
    tmp || part || link_name(n).is_some() || n.strip_suffix(".bin").or_else(|| n.strip_suffix(".meta")).is_some_and(is_sha)
}

impl BlobStore for FsStore {
    fn put(&self, name: &str, data: &[u8]) -> io::Result<()> {
        let tmp = self.dir.join(format!(".{name}.{:016x}", rand::random::<u64>()));
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
        io::Write::write_all(&mut o.open(&tmp)?, data).inspect_err(|_| {
            let _ = std::fs::remove_file(&tmp);
        })?;
        std::fs::rename(&tmp, self.dir.join(name)).inspect_err(|_| {
            let _ = std::fs::remove_file(&tmp);
        })
    }

    fn get(&self, name: &str) -> io::Result<Option<Vec<u8>>> {
        let p = self.dir.join(name);
        if self.expired(&p) {
            let _ = std::fs::remove_file(&p);
            return Ok(None);
        }
        match std::fs::read(&p) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn exists(&self, name: &str) -> io::Result<bool> {
        let p = self.dir.join(name);
        if self.expired(&p) {
            let _ = std::fs::remove_file(&p);
            return Ok(false);
        }
        p.try_exists()
    }

    fn delete(&self, name: &str) -> io::Result<bool> {
        match std::fs::remove_file(self.dir.join(name)) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    fn link(&self, sha: &str, case: Option<&str>, at: i64) -> io::Result<()> {
        case.map_or(Ok(()), |c| self.put(&format!("{sha}.{c}.link"), at.to_string().as_bytes()))
    }

    fn links(&self, case: &str) -> io::Result<Vec<(String, i64)>> {
        let mut out = vec![];
        for e in std::fs::read_dir(&self.dir)? {
            let e = e?;
            let n = e.file_name();
            if let Some((sha, _)) = n.to_str().and_then(link_name).filter(|(_, c)| *c == case) {
                match std::fs::read_to_string(e.path()) {
                    Ok(t) => out.extend(t.parse().ok().map(|at| (sha.to_string(), at))),
                    Err(x) if x.kind() == io::ErrorKind::NotFound => {} // deleted meanwhile
                    Err(x) => return Err(x),
                }
            }
        }
        Ok(out)
    }

    fn unlink(&self, sha: &str) -> io::Result<()> {
        for e in std::fs::read_dir(&self.dir)?.flatten() {
            if let Some(n) = e.file_name().to_str().filter(|n| link_name(n).is_some_and(|(s, _)| s == sha)) {
                self.delete(n)?;
            }
        }
        Ok(())
    }

    fn sweep(&self) -> usize {
        let Ok(rd) = std::fs::read_dir(&self.dir) else { return 0 };
        rd.flatten().filter(|e| {
            let n = e.file_name();
            // a re-upload to one case keeps the file, so its older links to other cases stay as well
            let linked = |n: &str| link_name(n).is_some_and(|(sha, _)| self.exists(&format!("{sha}.bin")).unwrap_or(true));
            n.to_str().is_some_and(|n| ours(n) && self.expired(&e.path()) && !linked(n)) && std::fs::remove_file(e.path()).is_ok()
        }).count()
    }
}

/// Redis keys `{prefix}evidence:{name}`, set with `EX` = the TTL, so Redis deletes them on expiry. Links: a hash
/// `evidence:case:{case hash}` (sha256 -> link time) for each case and a set `evidence:{sha256}.cases` for each file, which finds the
/// hashes to keep alive when the file is uploaded again and to clean when it is deleted.
pub struct RedisStore {
    d: Arc<Durable>,
    ttl: Duration,
}

impl RedisStore {
    pub fn new(d: Arc<Durable>, ttl: Duration) -> RedisStore {
        RedisStore { d, ttl }
    }

    fn key(&self, name: &str) -> String {
        self.d.prefixed(&format!("evidence:{name}"))
    }

    /// Let `k` live for the retention from now, never shortening it (a hash also holds files of a longer retention).
    fn extend(&self, c: &mut redis::Connection, k: &str) -> redis::RedisResult<()> {
        let ttl = self.ttl.as_secs().max(1) as i64;
        if redis::cmd("TTL").arg(k).query::<i64>(c)? < ttl {
            redis::cmd("EXPIRE").arg(k).arg(ttl).query::<i64>(c)?;
        }
        Ok(())
    }
}

impl BlobStore for RedisStore {
    fn put(&self, name: &str, data: &[u8]) -> io::Result<()> {
        let (k, ttl) = (self.key(name), life(name, self.ttl).as_secs().max(1));
        self.d.with_con(|c| redis::cmd("SET").arg(&k).arg(data).arg("EX").arg(ttl).query::<()>(c)).map_err(io::Error::other)
    }

    fn get(&self, name: &str) -> io::Result<Option<Vec<u8>>> {
        let k = self.key(name);
        self.d.with_con(|c| redis::cmd("GET").arg(&k).query(c)).map_err(io::Error::other)
    }

    fn exists(&self, name: &str) -> io::Result<bool> {
        let k = self.key(name);
        self.d.with_con(|c| redis::cmd("EXISTS").arg(&k).query::<i64>(c)).map(|n| n > 0).map_err(io::Error::other)
    }

    fn delete(&self, name: &str) -> io::Result<bool> {
        let k = self.key(name);
        self.d.with_con(|c| redis::cmd("DEL").arg(&k).query::<i64>(c)).map(|n| n > 0).map_err(io::Error::other)
    }

    fn link(&self, sha: &str, case: Option<&str>, at: i64) -> io::Result<()> {
        let refs = self.key(&format!("{sha}.cases"));
        self.d.with_con(|c| {
            if let Some(case) = case {
                redis::cmd("HSET").arg(self.key(&format!("case:{case}"))).arg(sha).arg(at).query::<i64>(c)?;
                redis::cmd("SADD").arg(&refs).arg(case).query::<i64>(c)?;
            }
            self.extend(c, &refs)?;
            for case in redis::cmd("SMEMBERS").arg(&refs).query::<Vec<String>>(c)? {
                self.extend(c, &self.key(&format!("case:{case}")))?;
            }
            Ok(())
        }).map_err(io::Error::other)
    }

    fn links(&self, case: &str) -> io::Result<Vec<(String, i64)>> {
        let k = self.key(&format!("case:{case}"));
        self.d.with_con(|c| redis::cmd("HGETALL").arg(&k).query(c)).map_err(io::Error::other)
    }

    fn unlink(&self, sha: &str) -> io::Result<()> {
        let refs = self.key(&format!("{sha}.cases"));
        self.d.with_con(|c| {
            for case in redis::cmd("SMEMBERS").arg(&refs).query::<Vec<String>>(c)? {
                redis::cmd("HDEL").arg(self.key(&format!("case:{case}"))).arg(sha).query::<i64>(c)?;
            }
            redis::cmd("DEL").arg(&refs).query::<i64>(c).map(|_| ())
        }).map_err(io::Error::other)
    }
}

/// Least time between two sweeps of the bucket by one process, pages (of at most 1,000 names) one sweep lists and
/// objects it deletes: it runs during an upload.
const SWEEP_EVERY: Duration = Duration::from_secs(3600);
const SWEEP_PAGES: usize = 5;
const SWEEP_DELETES: usize = 100;

/// Calls to a store that run at the same time where one request needs many.
const AT_ONCE: usize = 16;

/// `f` of every item, all at the same time, in the items' order.
fn at_once<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    std::thread::scope(|s| {
        let running: Vec<_> = items.iter().map(|x| s.spawn(|| f(x))).collect();
        running.into_iter().map(|t| t.join().unwrap_or_else(|p| std::panic::resume_unwind(p))).collect()
    })
}

/// Cloudflare R2. Objects are `{prefix}evidence/{name}`, parts under `{prefix}evidence/parts/`, and their age is the
/// Last-Modified R2 reports: past the retention an object is refused and deleted on access, and [`BlobStore::sweep`]
/// deletes the rest. A link is two empty objects whose names hold the link time: `case/{case hash}/{sha256}.{ms}`,
/// which lists a case's files, and `{sha256}.{case hash}.{ms}.link`, which finds a file's links.
pub struct R2Store {
    s3: S3,
    root: String,
    ttl: Duration,
    swept: Mutex<Option<Instant>>,
}

impl R2Store {
    pub fn new(s3: S3, prefix: &str, ttl: Duration) -> R2Store {
        R2Store { s3, root: format!("{prefix}evidence/"), ttl, swept: Mutex::new(None) }
    }

    fn key(&self, name: &str) -> String {
        format!("{}{}{name}", self.root, if name.ends_with(".part") { "parts/" } else { "" })
    }

    fn expired(&self, name: &str, written: chrono::DateTime<chrono::Utc>) -> bool {
        (chrono::Utc::now() - written).to_std().is_ok_and(|age| age >= life(name, self.ttl))
    }

    /// The names under the root that start with `prefix` and have not expired.
    fn names(&self, prefix: &str) -> io::Result<Vec<String>> {
        let (prefix, mut after, mut out) = (format!("{}{prefix}", self.root), String::new(), vec![]);
        loop {
            let (page, more) = self.s3.list(&prefix, &after)?;
            after = page.last().map(|o| o.0.clone()).unwrap_or_default();
            out.extend(page.into_iter().filter(|(k, at)| !self.expired(k, *at)).filter_map(|(k, _)| k.strip_prefix(&self.root).map(String::from)));
            if !more || after.is_empty() {
                return Ok(out);
            }
        }
    }

    /// (case hash, link time) of a file's links.
    fn links_of(&self, sha: &str) -> io::Result<Vec<(String, i64)>> {
        Ok(self.names(&format!("{sha}."))?.iter().filter_map(|n| match n.split('.').collect::<Vec<_>>()[..] {
            [_, case, at, "link"] => Some((case.to_string(), at.parse().ok()?)),
            _ => None,
        }).collect())
    }

    /// The two objects of a link, the one that finds it from the file first: written in this order and deleted in the
    /// other, so that a link that is listed can always be found and deleted.
    fn link_keys(&self, sha: &str, case: &str, at: i64) -> [String; 2] {
        [format!("{}{sha}.{case}.{at}.link", self.root), format!("{}case/{case}/{sha}.{at}", self.root)]
    }

    fn put_link(&self, sha: &str, case: &str, at: i64) -> io::Result<()> {
        self.link_keys(sha, case, at).iter().try_for_each(|k| self.s3.put(k, b""))
    }

    fn delete_link(&self, sha: &str, case: &str, at: i64) -> io::Result<()> {
        self.link_keys(sha, case, at).iter().rev().try_for_each(|k| self.s3.delete(k))
    }

    /// Delete expired objects: the parts, then from a random place round to the start, so that in a bucket too big for
    /// one sweep everything gets its turn.
    fn sweep_now(&self) -> io::Result<usize> {
        let mut seen: BTreeMap<_, _> = self.s3.list(&format!("{}parts/", self.root), "")?.0.into_iter().collect();
        let (mut after, mut wrapped) = (format!("{}{:02x}", self.root, rand::random::<u8>()), false);
        for _ in 0..SWEEP_PAGES {
            let (page, more) = self.s3.list(&self.root, &after)?;
            after = page.last().filter(|_| more).map(|o| o.0.clone()).unwrap_or_default();
            seen.extend(page);
            if !more && std::mem::replace(&mut wrapped, true) {
                break;
            }
        }
        let old = seen.iter().filter(|(k, at)| self.expired(k, **at) && k.strip_prefix(&self.root).is_some_and(r2_name));
        let old: Vec<&String> = old.map(|(k, _)| k).take(SWEEP_DELETES).collect();
        // an upload may have written one again since it was listed: ask right before the delete
        let delete = |k: &&String| Ok(if self.s3.head(k)?.is_some_and(|at| self.expired(k, at)) { self.s3.delete(k).map(|_| 1)? } else { 0 });
        old.chunks(AT_ONCE).flat_map(|c| at_once(c, delete)).sum()
    }
}

/// Whether a name under the root is one [`R2Store`] wrote.
fn r2_name(n: &str) -> bool {
    match n.split(['/', '.']).collect::<Vec<_>>()[..] {
        [sha, "bin" | "meta"] => is_sha(sha),
        [sha, case, at, "link"] | ["case", case, sha, at] => is_sha(sha) && is_sha(case) && at.parse::<i64>().is_ok(),
        ["parts", sha, uploader, i, "part"] => is_sha(sha) && is_sha(uploader) && i.parse::<usize>().is_ok(),
        _ => false,
    }
}

impl BlobStore for R2Store {
    fn put(&self, name: &str, data: &[u8]) -> io::Result<()> {
        self.s3.put(&self.key(name), data)
    }

    fn get(&self, name: &str) -> io::Result<Option<Vec<u8>>> {
        let k = self.key(name);
        Ok(self.s3.get(&k)?.and_then(|(b, at)| if self.expired(name, at) {
            let _ = self.s3.delete(&k);
            None
        } else {
            Some(b)
        }))
    }

    fn exists(&self, name: &str) -> io::Result<bool> {
        let k = self.key(name);
        Ok(self.s3.head(&k)?.is_some_and(|at| {
            let old = self.expired(name, at);
            if old {
                let _ = self.s3.delete(&k);
            }
            !old
        }))
    }

    fn delete(&self, name: &str) -> io::Result<bool> {
        // S3 answers the same whether there was an object or not
        let there = self.exists(name)?;
        if there {
            self.s3.delete(&self.key(name))?;
        }
        Ok(there)
    }

    fn link(&self, sha: &str, case: Option<&str>, at: i64) -> io::Result<()> {
        let old = self.links_of(sha)?;
        if let Some(case) = case {
            self.put_link(sha, case, at)?;
        }
        for (c, t) in old {
            if case != Some(c.as_str()) {
                self.put_link(sha, &c, t)?; // written again, so that it lives as long as the file does from now
            } else if t != at {
                self.delete_link(sha, &c, t)?; // the new link replaces it
            }
        }
        Ok(())
    }

    fn links(&self, case: &str) -> io::Result<Vec<(String, i64)>> {
        let mut out = BTreeMap::new();
        for n in self.names(&format!("case/{case}/"))? {
            let link = n.rsplit('/').next().and_then(|l| l.split_once('.')).and_then(|(sha, at)| Some((sha.to_string(), at.parse::<i64>().ok()?)));
            if let Some((sha, at)) = link {
                let newest = out.entry(sha).or_insert(at);
                *newest = at.max(*newest);
            }
        }
        Ok(out.into_iter().collect())
    }

    fn unlink(&self, sha: &str) -> io::Result<()> {
        self.links_of(sha)?.iter().try_for_each(|(case, at)| self.delete_link(sha, case, *at))
    }

    /// At most once an hour in one process, or on the next upload while there is more to delete.
    fn sweep(&self) -> usize {
        let set = |t| std::mem::replace(&mut *self.swept.lock().unwrap_or_else(|p| p.into_inner()), t);
        let last = set(Some(Instant::now()));
        if last.is_some_and(|t| t.elapsed() < SWEEP_EVERY) {
            set(last);
            return 0;
        }
        let n = self.sweep_now().unwrap_or_else(|e| {
            eprintln!("{} evidence store: sweep not finished ({e})", rusetect::branding::NAME);
            0
        });
        if n == SWEEP_DELETES {
            set(None);
        }
        n
    }
}

/// The configured upload store: a backend, the cipher (None when RUSETECT_UPLOAD_KEY is missing or invalid, which
/// refuses every upload and read), the backend's size limit and the retention.
pub struct Uploads {
    blobs: Arc<dyn BlobStore>,
    cipher: Option<Aes256Gcm>,
    pub backend: &'static str,
    pub max: usize,
    pub ttl: Duration,
}

/// Whether uploads, and extractions made from them, may be sent to an AI provider: off unless [`AI_UPLOADS`] is exactly
/// `1`, which the bank sets only after its legal and privacy sign-off (docs/EVIDENCE_UPLOADS.md, decision 3).
pub(crate) fn ai_uploads() -> bool {
    std::env::var(AI_UPLOADS).as_deref() == Ok("1")
}

/// A 32-byte key from standard base64; None otherwise. The value is never logged.
pub fn parse_key(raw: Option<&str>) -> Option<[u8; 32]> {
    base64::engine::general_purpose::STANDARD.decode(raw?.trim()).ok()?.try_into().ok()
}

/// RUSETECT_UPLOAD_TTL_DAYS, default 90; a value that is not a whole number from 1 keeps the default.
pub fn ttl_days(raw: Option<&str>) -> u64 {
    match raw.map(str::trim).filter(|v| !v.is_empty()) {
        None => DEFAULT_TTL_DAYS,
        Some(v) => v.parse().ok().filter(|d| *d >= 1).unwrap_or_else(|| {
            eprintln!("{} {UPLOAD_TTL_DAYS} is not a whole number of days from 1: using {DEFAULT_TTL_DAYS}", rusetect::branding::NAME);
            DEFAULT_TTL_DAYS
        }),
    }
}

/// The R2 client that `env` configures ([`R2_VARS`]), or what is wrong, naming variables and never their values.
fn r2_client(env: impl Fn(&str) -> Option<String>) -> Result<S3, String> {
    let v = R2_VARS.map(|k| env(k).map(|v| v.trim().to_string()).unwrap_or_default());
    let missing: Vec<_> = R2_VARS.into_iter().zip(&v).filter(|(_, v)| v.is_empty()).map(|(k, _)| k).collect();
    if !missing.is_empty() {
        return Err(format!("needs {}", missing.join(", ")));
    }
    S3::new(&v[0], &v[1], &v[2], &v[3])
}

/// The backend `env` configures, with its name and size limit: RUSETECT_UPLOAD_DIR (filesystem) first, else
/// RUSETECT_UPLOAD_STORE=r2, or =redis with the live store's Redis. None when neither is set, or why it cannot be used,
/// without a value. A demo gets no R2: its keys are published, so anybody could fill a bucket that is paid by use.
fn backend(env: impl Fn(&str) -> Option<String>, demo: bool, redis: Option<Arc<Durable>>, ttl: Duration) -> Result<Option<(Arc<dyn BlobStore>, &'static str, usize)>, String> {
    if let Some(dir) = env(UPLOAD_DIR) {
        let s = FsStore::new(dir.into(), ttl).map_err(|e| format!("{UPLOAD_DIR} cannot be used ({e})"))?;
        return Ok(Some((Arc::new(s), "filesystem", FS_MAX)));
    }
    Ok(Some(match env(UPLOAD_STORE).as_deref() {
        None => return Ok(None),
        Some("redis") => {
            let d = redis.ok_or_else(|| format!("{UPLOAD_STORE}=redis needs REDIS_URL"))?;
            (Arc::new(RedisStore::new(d, ttl)), "redis", REDIS_MAX)
        }
        Some("r2") if demo => return Err(format!("{UPLOAD_STORE}=r2 is not allowed with RUSETECT_DEMO=1 (the demo's keys are public)")),
        Some("r2") => {
            let s3 = r2_client(env).map_err(|e| format!("{UPLOAD_STORE}=r2 {e}"))?;
            (Arc::new(R2Store::new(s3, &crate::live::key_prefix(), ttl)), "r2", R2_MAX)
        }
        Some(_) => return Err(format!("{UPLOAD_STORE} is neither redis nor r2")),
    }))
}

/// The upload store the environment configures ([`backend`]); None (uploads off) without one, or with one stderr line
/// when it cannot be used.
pub fn from_env(redis: Option<Arc<Durable>>) -> Option<Arc<Uploads>> {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
    let ttl = Duration::from_secs(ttl_days(env(UPLOAD_TTL_DAYS).as_deref()) * 86_400);
    let (blobs, backend, max) = backend(env, crate::demo_declared(), redis, ttl).unwrap_or_else(|e| {
        eprintln!("{} {e}: evidence uploads are off", rusetect::branding::NAME);
        None
    })?;
    let key = parse_key(env(UPLOAD_KEY).as_deref());
    if key.is_none() {
        eprintln!("{} {UPLOAD_KEY} is missing or not 32 bytes of base64: evidence uploads are refused", rusetect::branding::NAME);
    }
    Some(Arc::new(Uploads::new(blobs, key, backend, max, ttl)))
}

/// A content address: 64 lowercase hex characters.
pub fn is_sha(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn io_err(e: io::Error) -> ApiError {
    eprintln!("{} evidence store: {e}", rusetect::branding::NAME);
    ApiError::new(503, "the evidence store did not answer")
}

impl Uploads {
    pub fn new(blobs: Arc<dyn BlobStore>, key: Option<[u8; 32]>, backend: &'static str, max: usize, ttl: Duration) -> Uploads {
        Uploads { blobs, cipher: key.map(|k| Aes256Gcm::new(&k.into())), backend, max, ttl }
    }

    fn cipher(&self) -> Result<&Aes256Gcm, ApiError> {
        self.cipher.as_ref().ok_or_else(|| ApiError { status: 503, detail: json!({"code": "upload_key_missing",
            "detail": format!("evidence storage is configured but {UPLOAD_KEY} is missing or not 32 bytes of base64, so uploads are refused")}) })
    }

    /// nonce (12 bytes) || AES-256-GCM ciphertext; the blob name is the associated data, so blobs cannot be swapped.
    fn seal(&self, name: &str, plain: &[u8]) -> Result<Vec<u8>, ApiError> {
        let c = self.cipher()?;
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ct = c.encrypt(&nonce, Payload { msg: plain, aad: name.as_bytes() }).map_err(|_| ApiError::new(500, "encryption failed"))?;
        Ok([nonce.as_slice(), &ct].concat())
    }

    fn open(&self, name: &str, sealed: &[u8]) -> Result<Vec<u8>, ApiError> {
        let c = self.cipher()?;
        if sealed.len() < 12 {
            return Err(ApiError::new(500, "a stored upload is damaged"));
        }
        let (nonce, ct) = sealed.split_at(12);
        c.decrypt(nonce.into(), Payload { msg: ct, aad: name.as_bytes() }).map_err(|_| ApiError::new(500, "a stored upload failed its integrity check (wrong key?)"))
    }

    pub fn save(&self, meta: &Value, content: &[u8]) -> Result<(), ApiError> {
        let sha = meta["sha256"].as_str().filter(|s| is_sha(s)).ok_or_else(|| ApiError::new(500, "bad upload id"))?;
        let (bin, m) = (format!("{sha}.bin"), format!("{sha}.meta"));
        let (sealed_bin, sealed_meta) = (self.seal(&bin, content)?, self.seal(&m, meta.to_string().as_bytes())?);
        self.blobs.put(&bin, &sealed_bin).map_err(io_err)?;
        self.blobs.put(&m, &sealed_meta).map_err(io_err)
    }

    /// Keep `extraction` with a stored upload's metadata, read afresh so a re-upload's newer fields (its TTL) stay;
    /// `404` without writing when the upload was deleted or expired meanwhile. The rewrite restarts the metadata's TTL,
    /// and a delete may land between the read and the write, so [`Uploads::meta`] goes by the content.
    pub fn save_extraction(&self, sha: &str, extraction: Value) -> Result<(), ApiError> {
        let mut meta = self.meta(sha)?.ok_or_else(not_found)?;
        meta["extraction"] = extraction;
        let m = format!("{sha}.meta");
        self.blobs.put(&m, &self.seal(&m, meta.to_string().as_bytes())?).map_err(io_err)
    }

    /// Metadata, or None when it or the content is gone (expired or deleted): metadata that outlived its content (an
    /// extraction rewrote it) is gone too.
    pub fn meta(&self, sha: &str) -> Result<Option<Value>, ApiError> {
        if !self.blobs.exists(&format!("{sha}.bin")).map_err(io_err)? {
            return Ok(None);
        }
        self.read_meta(sha)
    }

    /// The decrypted metadata alone, or None when it is gone.
    fn read_meta(&self, sha: &str) -> Result<Option<Value>, ApiError> {
        let m = format!("{sha}.meta");
        let Some(b) = self.blobs.get(&m).map_err(io_err)? else { return Ok(None) };
        Ok(Some(serde_json::from_slice(&self.open(&m, &b)?).map_err(|_| ApiError::new(500, "stored metadata is damaged"))?))
    }

    /// Metadata and content, or None when either is gone (expired or deleted).
    pub fn load(&self, sha: &str) -> Result<Option<(Value, Vec<u8>)>, ApiError> {
        let bin = format!("{sha}.bin");
        let Some(c) = self.blobs.get(&bin).map_err(io_err)? else { return Ok(None) };
        let Some(meta) = self.read_meta(sha)? else { return Ok(None) };
        Ok(Some((meta, self.open(&bin, &c)?)))
    }

    /// Parts a file of the largest size needs, and so the highest part number.
    fn max_parts(&self) -> usize {
        self.max.div_ceil(PART_MAX)
    }

    /// The file of an uploader's parts 1 to `parts`, once its SHA-256 is the id it was sent under.
    fn assemble(&self, sha: &str, uploader: &str, parts: usize) -> Result<Vec<u8>, ApiError> {
        let mut out = vec![];
        for n in 1..=parts {
            let name = part_name(sha, uploader, n);
            let sealed = self.blobs.get(&name).map_err(io_err)?.ok_or_else(|| ApiError { status: 409, detail: json!({"code": "part_missing", "part": n,
                "detail": format!("part {n} was not sent by this analyst, or is older than a day: send it, then complete the upload again")}) })?;
            out.extend(self.open(&name, &sealed)?);
            if out.len() > self.max {
                return Err(too_large(self.max));
            }
        }
        if hex::encode(Sha256::digest(&out)) != sha {
            return Err(refused(422, "hash_mismatch", "the parts together do not have the declared SHA-256: nothing was stored"));
        }
        Ok(out)
    }

    pub fn remove(&self, sha: &str) -> Result<bool, ApiError> {
        let a = self.blobs.delete(&format!("{sha}.meta")).map_err(io_err)?;
        let gone = self.blobs.delete(&format!("{sha}.bin")).map_err(io_err)? || a;
        // the file is gone either way: a link left behind lists nothing
        if let Err(e) = self.blobs.unlink(sha) {
            eprintln!("{} evidence store: links of a deleted upload not removed ({e})", rusetect::branding::NAME);
        }
        Ok(gone)
    }

    /// Link a file just saved with this metadata to `case`; without one, only keep its other links alive. The time is
    /// taken after the save and never before `uploaded_at`, so it is older only when the file was deleted and stored anew.
    pub fn link(&self, meta: &Value, case: Option<&str>) -> Result<(), ApiError> {
        let at = chrono::Utc::now().timestamp_millis().max(uploaded_ms(meta));
        self.blobs.link(meta["sha256"].as_str().unwrap_or(""), case.map(case_hash).as_deref(), at).map_err(io_err)
    }

    /// The stored files linked to a case since `since` (ms), newest link first, at most `limit`.
    pub fn for_case(&self, case: &str, since: i64, limit: usize) -> Result<CaseFiles, ApiError> {
        self.cipher()?;
        let mut links = self.blobs.links(&case_hash(case)).map_err(io_err)?;
        links.retain(|(_, at)| *at >= since);
        links.sort_by(|a, b| (b.1, &b.0).cmp(&(a.1, &a.0)));
        let mut out = CaseFiles::default();
        for some in links.chunks(AT_ONCE) {
            for ((_, at), m) in some.iter().zip(at_once(some, |(sha, _)| self.meta(sha))) {
                match m {
                    Ok(Some(m)) if *at >= uploaded_ms(&m) => {
                        if out.files.len() == limit {
                            out.more = true;
                            return Ok(out);
                        }
                        out.files.push(m);
                    }
                    Ok(_) => {} // gone, or deleted and stored anew without this case
                    Err(e) if e.status == 500 => out.unreadable += 1, // another key or damaged: the other files still list
                    Err(e) => return Err(e),
                }
            }
        }
        Ok(out)
    }
}

/// What [`Uploads::for_case`] found: the metadata, whether the limit cut the list, and how many files failed to decrypt.
#[derive(Default)]
pub struct CaseFiles {
    pub files: Vec<Value>,
    pub more: bool,
    pub unreadable: usize,
}

fn case_hash(case: &str) -> String {
    hex::encode(Sha256::digest(case.as_bytes()))
}

pub(crate) fn ms(t: &Value) -> i64 {
    t.as_str().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map_or(0, |t| t.timestamp_millis())
}

fn uploaded_ms(meta: &Value) -> i64 {
    ms(&meta["uploaded_at"])
}

/// When the case this server holds was opened (ms), 0 when it holds none: without Redis, or after a demo reset, case
/// numbers start again, and an older case's files must not show up on the new case with its number.
pub(crate) fn opened_ms(app: &AppRef, case: &str) -> Result<i64, ApiError> {
    crate::live::act_on_case(app, case, false, |s| Ok(s.cases.get(case).map_or(0, |c| ms(&c["created_at"]))))
}

/// The type from the first bytes only: PDF, PNG, JPEG, else UTF-8 text without NUL (CSV when every one of the first
/// lines has the same number, at least one, of commas). None for anything else.
pub fn sniff(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"%PDF-") {
        return Some("application/pdf");
    }
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    let s = std::str::from_utf8(b).ok().filter(|s| !s.is_empty() && !s.contains('\0'))?;
    let commas: Vec<usize> = s.lines().filter(|l| !l.trim().is_empty()).take(20).map(|l| l.matches(',').count()).collect();
    let csv = commas.len() >= 2 && commas[0] >= 1 && commas.iter().all(|n| *n == commas[0]);
    Some(if csv { "text/csv" } else { "text/plain" })
}

/// Whether a declared Content-Type agrees with the detected one. No declaration, or `application/octet-stream`, says
/// nothing; text/plain and text/csv stand for each other.
pub fn declared_ok(declared: Option<&str>, detected: &str) -> bool {
    let Some(d) = declared.map(|d| d.split(';').next().unwrap_or("").trim().to_ascii_lowercase()) else { return true };
    let d = if d == "image/jpg" { "image/jpeg".to_string() } else { d };
    let text = |t: &str| t == "text/plain" || t == "text/csv";
    d.is_empty() || d == "application/octet-stream" || d == detected || (text(&d) && text(detected))
}

fn ext(media_type: &str) -> &'static str {
    match media_type {
        "application/pdf" => "pdf",
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "text/csv" => "csv",
        _ => "txt",
    }
}

pub(crate) fn store(app: &AppRef) -> Result<Arc<Uploads>, PyJson> {
    app.state.lock().unwrap_or_else(|p| p.into_inner()).uploads.clone()
        .ok_or_else(|| PyJson(StatusCode::SERVICE_UNAVAILABLE, json!({"evidence": "not_configured"})))
}

/// The caller's key (checked here too, so demo mode is covered), its role, and a fresh `X-Nonce` when `nonce`.
pub(crate) async fn caller(app: &AppRef, h: &HeaderMap, role_ok: fn(&str) -> bool, refusal: &'static str, nonce: bool) -> Result<Analyst, ApiError> {
    let who = analyst_for(header(h, "x-analyst-key").as_deref()).ok_or_else(|| ApiError::new(401, "missing or unknown X-Analyst-Key"))?;
    if !role_ok(&who.role) {
        return Err(ApiError::new(403, refusal));
    }
    if nonce {
        crate::use_nonce_async(app, h).await?;
    }
    Ok(who)
}

pub(crate) fn analyst_plus(r: &str) -> bool {
    allowed(r, "hold")
}

fn any_role(_: &str) -> bool {
    true
}

fn supervisor(r: &str) -> bool {
    r == "supervisor"
}

pub(crate) const ANALYST_ONLY: &str = "evidence uploads and their content need an analyst or supervisor key";

fn refused(status: u16, code: &str, detail: impl Into<String>) -> ApiError {
    ApiError { status, detail: json!({"code": code, "detail": detail.into()}) }
}

fn not_found() -> ApiError {
    ApiError::new(404, "no such upload (never stored, deleted or expired)")
}

/// `?case_id=`, as sent.
pub(crate) fn case_param(uri: &axum::http::Uri) -> Option<String> {
    uri.query().into_iter().flat_map(|q| q.split('&')).find_map(|kv| kv.strip_prefix("case_id=")).map(String::from)
}

fn too_large(limit: usize) -> ApiError {
    ApiError { status: 413, detail: json!({"code": "upload_too_large", "limit_bytes": limit}) }
}

/// (file bytes, declared type, case id) from a multipart form (`file`, optional `case_id`) or a raw body.
async fn read_upload(req: Request, max: usize) -> Result<(Vec<u8>, Option<String>, Option<String>), ApiError> {
    let too_big = || too_large(max);
    let mut case = case_param(req.uri());
    let declared = header(req.headers(), "content-type");
    if !declared.as_deref().is_some_and(|c| c.to_ascii_lowercase().starts_with("multipart/form-data")) {
        let b = axum::body::to_bytes(req.into_body(), max).await.map_err(|_| too_big())?;
        return Ok((b.to_vec(), declared, case));
    }
    let mut form = Multipart::from_request(req, &()).await.map_err(|e| ApiError::new(422, format!("multipart: {}", e.body_text())))?;
    let mut file = None;
    while let Some(f) = form.next_field().await.map_err(|e| if e.status() == StatusCode::PAYLOAD_TOO_LARGE { too_big() } else { ApiError::new(422, format!("multipart: {}", e.body_text())) })? {
        match f.name() {
            Some("file") if file.is_none() => {
                let ct = f.content_type().map(String::from);
                let b = f.bytes().await.map_err(|_| too_big())?;
                file = Some((b.to_vec(), ct));
            }
            Some("case_id") => case = Some(f.text().await.map_err(|e| ApiError::new(422, format!("case_id: {}", e.body_text())))?),
            _ => return Err(ApiError::new(422, "multipart: only one `file` and an optional `case_id` field")),
        }
    }
    let (b, ct) = file.ok_or_else(|| ApiError::new(422, "multipart: a `file` field is required"))?;
    Ok((b, ct, case))
}

/// `POST /api/v2/evidence/uploads` (analyst or supervisor, `X-Nonce`): the file as a multipart `file` field (with an
/// optional `case_id` field) or as the raw body with `?case_id=`. `201` with the metadata; `413` over the backend's
/// limit, or over 8 MB: a larger file is sent in parts ([`part`]); `415` for a type the magic bytes do not show as PDF, PNG, JPEG or UTF-8 text/CSV, or one that contradicts the
/// declared Content-Type. With a case the file is linked to it (`503` when that fails). Appends `evidence_upload` (uploader, sha256, size, type, case; no content) to the ledger.
pub async fn upload(State(app): State<AppRef>, req: Request) -> Response {
    match upload_inner(app, req).await {
        Ok(r) | Err(r) => r,
    }
}

async fn upload_inner(app: AppRef, req: Request) -> Result<Response, Response> {
    let st = store(&app).map_err(IntoResponse::into_response)?;
    let e = |e: ApiError| e.into_response();
    st.cipher().map_err(e)?;
    let who = caller(&app, req.headers(), analyst_plus, ANALYST_ONLY, true).await.map_err(e)?;
    let max = st.max.min(FS_MAX);
    if req.headers().get("content-length").and_then(|v| v.to_str().ok()?.parse::<usize>().ok()).is_some_and(|n| n > ROUTE_LIMIT) {
        return Err(e(too_large(max)));
    }
    let (content, declared, case) = read_upload(req, max).await.map_err(e)?;
    if content.len() > max {
        return Err(e(too_large(max)));
    }
    let kept = tokio::task::spawn_blocking(move || {
        let sha = hex::encode(Sha256::digest(&content));
        keep(&app, &st, &who.analyst, &sha, &content, declared.as_deref(), case.as_deref())
    });
    let meta = kept.await.map_err(|_| e(ApiError::new(500, "internal error")))?.map_err(e)?;
    Ok(PyJson(StatusCode::CREATED, meta).into_response())
}

fn plain_case(case: Option<&str>) -> Result<(), ApiError> {
    if case.is_some_and(|c| !crate::copilot::id_segment(c)) { Err(ApiError::new(422, "case_id: a plain case id")) } else { Ok(()) }
}

/// Check and store a whole file, however it arrived: its type, its case link and its ledger entry. It blocks, and does all
/// of it in the caller's one blocking task, which goes on when the client disconnects: a file that is stored is ledgered.
fn keep(app: &AppRef, st: &Uploads, who: &str, sha: &str, content: &[u8], declared: Option<&str>, case: Option<&str>) -> Result<Value, ApiError> {
    if content.is_empty() {
        return Err(ApiError::new(422, "the file is empty"));
    }
    plain_case(case)?;
    let media_type = sniff(content).ok_or_else(|| refused(415, "unsupported_type", "only PDF, PNG, JPEG and UTF-8 text or CSV files are accepted (decided from the content)"))?;
    if !declared_ok(declared, media_type) {
        return Err(ApiError { status: 415, detail: json!({"code": "type_mismatch", "declared": declared.map(|d| crate::copilot::cut(d, 64)),
            "detected": media_type, "detail": "the declared Content-Type does not match the file's content"}) });
    }
    let now = chrono::Utc::now();
    let expires = now + chrono::Duration::seconds(st.ttl.as_secs() as i64);
    let mut meta = json!({"sha256": sha, "size": content.len(), "media_type": media_type, "case_id": case, "uploaded_by": who,
                          "uploaded_at": now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true), "expires_at": expires.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                          "backend": st.backend, "label": LABEL});
    // identical content already stored: its first uploader, case, time and last extraction stay; the TTL restarts from now
    let old = match st.meta(sha) {
        Err(e) if e.status == 500 => None, // under another key, or damaged: this upload replaces it
        old => old?,
    };
    if let Some(old) = old {
        for k in ["uploaded_by", "case_id", "uploaded_at"] {
            meta[k] = old[k].clone();
        }
        if !old["extraction"].is_null() {
            meta["extraction"] = old["extraction"].clone();
        }
    }
    st.save(&meta, content)?;
    st.link(&meta, case)?;
    let entry = app.state.lock().unwrap_or_else(|p| p.into_inner()).desk.append(json!({"type": "evidence_upload", "uploader": who, "sha256": sha,
        "size": meta["size"], "media_type": media_type, "case_id": case}));
    st.blobs.sweep();
    meta["ledger_seq"] = entry["seq"].clone();
    Ok(meta)
}

/// `POST /api/v2/evidence/uploads/{sha256}/parts/{n}` (analyst or supervisor, `X-Nonce`): part `n`, from 1, of a file too
/// large for one request, as the raw body, at most [`PART_MAX`]. `sha256` is the whole file's. The part is encrypted and
/// kept a day for this analyst alone; sending it again replaces it. `201`; nothing is listed until [`complete`].
pub async fn part(State(app): State<AppRef>, Path((sha, n)): Path<(String, String)>, req: Request) -> Response {
    let run = async {
        let e = |e: ApiError| e.into_response();
        let st = checked(&app, &sha).await?;
        let who = caller(&app, req.headers(), analyst_plus, ANALYST_ONLY, true).await.map_err(e)?;
        let last = st.max_parts();
        let n = n.parse().ok().filter(|n| (1..=last).contains(n)).ok_or_else(|| e(refused(422, "bad_part", format!("a part number from 1 to {last}"))))?;
        let b = axum::body::to_bytes(req.into_body(), PART_MAX).await.map_err(|_| e(too_large(PART_MAX)))?;
        if b.is_empty() {
            return Err(e(ApiError::new(422, "the part is empty")));
        }
        let out = json!({"sha256": sha, "part": n, "size": b.len()});
        tokio::task::spawn_blocking(move || {
            let name = part_name(&sha, &who.analyst, n);
            st.blobs.put(&name, &st.seal(&name, &b)?).map_err(io_err)
        }).await.map_err(|_| e(ApiError::new(500, "internal error")))?.map_err(e)?;
        Ok(PyJson(StatusCode::CREATED, out).into_response())
    };
    run.await.unwrap_or_else(|r| r)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CompleteIn {
    parts: usize,
    case_id: Option<String>,
    content_type: Option<String>,
}

/// Whole large files in memory at once, each with its encrypted copy; the other requests wait their turn.
static WHOLE_FILES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

/// `POST /api/v2/evidence/uploads/{sha256}/complete` (analyst or supervisor, `X-Nonce`), body `{parts, case_id?,
/// content_type?}`: joins the caller's own parts 1 to `parts` and stores the file as [`upload`] does, with the same
/// checks, answer and ledger entry. `409 part_missing`, `422 hash_mismatch`, `413` over the backend's limit. The parts
/// are deleted once the file is stored or its content refused, and kept when the same parts can still be completed: after
/// a missing part, a mistyped case or content type, or a `503`.
pub async fn complete(State(app): State<AppRef>, Path(sha): Path<String>, req: Request) -> Response {
    let run = async {
        let e = |e: ApiError| e.into_response();
        let st = checked(&app, &sha).await?;
        let who = caller(&app, req.headers(), analyst_plus, ANALYST_ONLY, true).await.map_err(e)?;
        let b = axum::body::to_bytes(req.into_body(), 64 * 1024).await.map_err(|_| e(ApiError::new(413, "body too large")))?;
        let input: CompleteIn = serde_json::from_slice(&b).map_err(|x| e(ApiError::new(422, format!("body: {x}"))))?;
        if !(1..=st.max_parts()).contains(&input.parts) {
            return Err(e(refused(422, "bad_part", format!("parts: 1 to {}", st.max_parts()))));
        }
        plain_case(input.case_id.as_deref()).map_err(e)?;
        let turn = WHOLE_FILES.acquire().await.map_err(|_| e(ApiError::new(500, "internal error")))?;
        let done = tokio::task::spawn_blocking(move || {
            let _turn = turn; // this task outlives a request whose client disconnected
            let done = st.assemble(&sha, &who.analyst, input.parts)
                .and_then(|c| keep(&app, &st, &who.analyst, &sha, &c, input.content_type.as_deref(), input.case_id.as_deref()));
            let again = done.as_ref().is_err_and(|x| x.status == 409 || x.status >= 500 || x.detail["code"] == "type_mismatch");
            if !again {
                // one that cannot be deleted now is swept within a day or so
                (1..=input.parts).for_each(|n| {
                    let _ = st.blobs.delete(&part_name(&sha, &who.analyst, n));
                });
            }
            done
        });
        let meta = done.await.map_err(|_| e(ApiError::new(500, "internal error")))?.map_err(e)?;
        Ok(PyJson(StatusCode::CREATED, meta).into_response())
    };
    run.await.unwrap_or_else(|r| r)
}

async fn checked(app: &AppRef, sha: &str) -> Result<Arc<Uploads>, Response> {
    let st = store(app).map_err(IntoResponse::into_response)?;
    st.cipher().map_err(IntoResponse::into_response)?;
    if !is_sha(sha) {
        return Err(not_found().into_response());
    }
    Ok(st)
}

/// The extraction quotes the content, which only an analyst or supervisor may read.
fn visible(mut m: Value, role: &str) -> Value {
    if let (false, Value::Object(o)) = (analyst_plus(role), &mut m) {
        o.remove("extraction");
    }
    m
}

/// Most files one list answers, and most an AI report names.
pub const LIST_MAX: usize = 200;

/// `GET /api/v2/evidence/uploads?case_id=` (any known key): the metadata of the files stored for a case, from the store's
/// own links, so it survives a restart: `{configured, limit_bytes, ai_extraction, files, more, unreadable}`, where
/// `ai_extraction` is [`ai_uploads`]. Without storage it answers `200 {"configured": false, "files": []}`, so opening a case is no error.
pub async fn list(State(app): State<AppRef>, uri: axum::http::Uri, h: HeaderMap) -> Result<PyJson, ApiError> {
    let who = caller(&app, &h, any_role, "", false).await?;
    let case = case_param(&uri).filter(|c| crate::copilot::id_segment(c)).ok_or_else(|| ApiError::new(422, "case_id: a plain case id"))?;
    let Ok(st) = store(&app) else { return Ok(PyJson(StatusCode::OK, json!({"configured": false, "files": []}))) };
    let limit = st.max;
    let got = tokio::task::spawn_blocking(move || st.for_case(&case, opened_ms(&app, &case)?, LIST_MAX)).await.map_err(|_| ApiError::new(500, "internal error"))??;
    let files: Vec<Value> = got.files.into_iter().map(|m| visible(m, &who.role)).collect();
    Ok(PyJson(StatusCode::OK, json!({"configured": true, "limit_bytes": limit, "ai_extraction": ai_uploads(), "files": files, "more": got.more, "unreadable": got.unreadable})))
}

/// `GET /api/v2/evidence/uploads/{sha256}` (any known key): the metadata, with the last extraction for an analyst or
/// supervisor only; `404` once deleted or expired.
pub async fn meta(State(app): State<AppRef>, Path(sha): Path<String>, h: HeaderMap) -> Response {
    let run = async {
        let st = checked(&app, &sha).await?;
        let who = caller(&app, &h, any_role, "", false).await.map_err(IntoResponse::into_response)?;
        let m = tokio::task::spawn_blocking(move || st.meta(&sha)).await.map_err(|_| ApiError::new(500, "internal error").into_response())?;
        match m {
            Ok(Some(m)) => Ok(PyJson(StatusCode::OK, visible(m, &who.role)).into_response()),
            Ok(None) => Err(not_found().into_response()),
            Err(e) => Err(e.into_response()),
        }
    };
    run.await.unwrap_or_else(|r| r)
}

/// The bytes a `Range` header asks for: None without one, `Err` when it is not one range of bytes inside the file.
fn range(header: Option<&str>, size: usize) -> Result<Option<std::ops::Range<usize>>, ()> {
    let Some(h) = header else { return Ok(None) };
    let (last, num) = (size.checked_sub(1).ok_or(())?, |s: &str| s.parse::<usize>().map_err(|_| ()));
    let (from, to) = match h.trim().strip_prefix("bytes=").and_then(|r| r.split_once('-')).ok_or(())? {
        ("", n) => (size - num(n)?.min(size), last),
        (a, "") => (num(a)?, last),
        (a, b) => (num(a)?, num(b)?.min(last)),
    };
    if from > to { Err(()) } else { Ok(Some(from..to + 1)) }
}

/// `GET /api/v2/evidence/uploads/{sha256}/content` (analyst or supervisor): the file, as an attachment with its
/// detected type, `nosniff` and a sandbox policy, never rendered inline. With `Range: bytes=...` (one range) `206` and
/// that part of it, else `416`. On Vercel an answer over [`PART_MAX`] is `422 range_required`, since the platform would
/// replace it with an error of its own.
pub async fn content(State(app): State<AppRef>, Path(sha): Path<String>, h: HeaderMap) -> Response {
    let run = async {
        let st = checked(&app, &sha).await?;
        caller(&app, &h, analyst_plus, ANALYST_ONLY, false).await.map_err(IntoResponse::into_response)?;
        let s2 = sha.clone();
        let turn = WHOLE_FILES.acquire().await.map_err(|_| ApiError::new(500, "internal error").into_response())?;
        let got = tokio::task::spawn_blocking(move || {
            let _turn = turn; // the blocking task can outlive a cancelled request
            st.load(&s2)
        }).await.map_err(|_| ApiError::new(500, "internal error").into_response())?;
        let (meta, bytes) = got.map_err(IntoResponse::into_response)?.ok_or_else(|| not_found().into_response())?;
        let (mt, size) = (sniff(&bytes).unwrap_or("application/octet-stream"), bytes.len());
        let disp = format!("attachment; filename=\"{sha}.{}\"", ext(meta["media_type"].as_str().unwrap_or(mt)));
        let part = range(header(&h, "range").as_deref(), size).map_err(|_| {
            let mut r = refused(416, "bad_range", format!("Range: one range of bytes inside the file's {size}")).into_response();
            r.headers_mut().insert("content-range", HeaderValue::from_str(&format!("bytes */{size}")).expect("ASCII"));
            r
        })?;
        if part.as_ref().map_or(size, |p| p.len()) > PART_MAX && std::env::var_os("VERCEL").is_some() {
            return Err(ApiError { status: 422, detail: json!({"code": "range_required", "limit_bytes": PART_MAX, "size": size,
                "detail": format!("this deployment answers at most {PART_MAX} bytes at a time: ask for the file in pieces, the first with Range: bytes=0-{}", PART_MAX - 1)}) }.into_response());
        }
        let mut r = Response::new(Body::from(part.as_ref().map(|p| bytes[p.clone()].to_vec()).unwrap_or(bytes)));
        if let Some(p) = part {
            *r.status_mut() = StatusCode::PARTIAL_CONTENT;
            r.headers_mut().insert("content-range", HeaderValue::from_str(&format!("bytes {}-{}/{size}", p.start, p.end - 1)).expect("ASCII"));
        }
        let hs = r.headers_mut();
        hs.insert("accept-ranges", HeaderValue::from_static("bytes"));
        hs.insert("content-type", HeaderValue::from_static(mt));
        hs.insert("content-disposition", HeaderValue::from_str(&disp).unwrap_or(HeaderValue::from_static("attachment")));
        hs.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
        hs.insert("content-security-policy", HeaderValue::from_static("sandbox; default-src 'none'"));
        hs.insert("cache-control", HeaderValue::from_static("no-store"));
        Ok::<_, Response>(r)
    };
    run.await.unwrap_or_else(|r| r)
}

/// `DELETE /api/v2/evidence/uploads/{sha256}` (supervisor, `X-Nonce`): deletes the file and its metadata and appends
/// `evidence_delete` (who, sha256) to the ledger; `404` when there was nothing to delete.
pub async fn remove(State(app): State<AppRef>, Path(sha): Path<String>, h: HeaderMap) -> Response {
    let run = async {
        let st = checked(&app, &sha).await?;
        let who = caller(&app, &h, supervisor, "deleting an upload needs a supervisor key", true).await.map_err(IntoResponse::into_response)?;
        // one blocking task, which goes on when the client disconnects: a file that is deleted is ledgered
        let done = tokio::task::spawn_blocking(move || {
            if !st.remove(&sha)? {
                return Err(not_found());
            }
            let entry = app.state.lock().unwrap_or_else(|p| p.into_inner()).desk.append(json!({"type": "evidence_delete", "by": who.analyst, "sha256": sha}));
            Ok(json!({"deleted": sha, "ledger_seq": entry["seq"]}))
        });
        let out = done.await.map_err(|_| ApiError::new(500, "internal error").into_response())?.map_err(IntoResponse::into_response)?;
        Ok(PyJson(StatusCode::OK, out).into_response())
    };
    run.await.unwrap_or_else(|r| r)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::Rng;

    fn tmp() -> PathBuf {
        std::env::temp_dir().join(format!("rusetect-ev-unit-{:016x}", rand::random::<u64>()))
    }

    fn uploads(dir: &std::path::Path, key: Option<[u8; 32]>) -> Uploads {
        let day = Duration::from_secs(86_400);
        Uploads::new(Arc::new(FsStore::new(dir.into(), day).unwrap()), key, "filesystem", FS_MAX, day)
    }

    #[test]
    fn magic_bytes_decide_the_type_and_declarations_must_agree() {
        assert_eq!(sniff(b"%PDF-1.7\n..."), Some("application/pdf"));
        assert_eq!(sniff(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(sniff(&[0xFF, 0xD8, 0xFF, 0xE0, 0, 0]), Some("image/jpeg"));
        assert_eq!(sniff(b"a,b,c\n1,2,3\n4,5,6\n"), Some("text/csv"));
        assert_eq!(sniff(b"Dear sir, I write about\nthe payment."), Some("text/plain"), "commas in prose are not CSV");
        assert_eq!(sniff(b"GIF89a\0\0"), None);
        assert_eq!(sniff(&[0xFF, 0xFE, 0x00]), None, "not UTF-8");
        assert_eq!(sniff(b""), None);
        assert!(declared_ok(None, "image/png") && declared_ok(Some("application/octet-stream"), "application/pdf"));
        assert!(declared_ok(Some("IMAGE/JPG"), "image/jpeg") && declared_ok(Some("text/plain; charset=utf-8"), "text/csv"));
        assert!(!declared_ok(Some("image/png"), "text/plain") && !declared_ok(Some("text/html"), "text/plain") && !declared_ok(Some("application/pdf"), "image/png"));
    }

    #[test]
    fn content_round_trips_encrypted_and_a_missing_or_wrong_key_is_refused() {
        assert_eq!(parse_key(Some(&base64::engine::general_purpose::STANDARD.encode([1u8; 32]))), Some([1u8; 32]));
        assert_eq!(parse_key(Some(&base64::engine::general_purpose::STANDARD.encode([1u8; 16]))), None, "16 bytes is not a 256-bit key");
        assert_eq!((parse_key(Some("not base64!")), parse_key(None)), (None, None));
        let dir = tmp();
        let u = uploads(&dir, Some([3u8; 32]));
        let sha = hex::encode(Sha256::digest(b"secret statement"));
        let meta = json!({"sha256": sha, "media_type": "text/plain"});
        u.save(&meta, b"secret statement").unwrap();
        let raw = std::fs::read(dir.join(format!("{sha}.bin"))).unwrap();
        assert!(!raw.windows(6).any(|w| w == b"secret"), "ciphertext on disk");
        assert_eq!(u.load(&sha).unwrap(), Some((meta.clone(), b"secret statement".to_vec())));
        let no_key = uploads(&dir, None);
        assert_eq!(no_key.load(&sha).unwrap_err().detail["code"], "upload_key_missing");
        assert_eq!(no_key.save(&meta, b"x").unwrap_err().status, 503);
        assert_eq!(uploads(&dir, Some([4u8; 32])).load(&sha).unwrap_err().status, 500, "another key fails the integrity check");
        // a blob moved under another name fails too (the name is authenticated)
        std::fs::copy(dir.join(format!("{sha}.bin")), dir.join(format!("{}.bin", "b".repeat(64)))).unwrap();
        std::fs::copy(dir.join(format!("{sha}.meta")), dir.join(format!("{}.meta", "b".repeat(64)))).unwrap();
        assert!(u.load(&"b".repeat(64)).is_err());
        assert!(u.remove(&sha).unwrap() && !u.remove(&sha).unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_extraction_merges_into_fresh_metadata_and_never_revives_a_deleted_upload() {
        let dir = tmp();
        let u = uploads(&dir, Some([5u8; 32]));
        let sha = hex::encode(Sha256::digest(b"x"));
        u.save(&json!({"sha256": sha, "expires_at": "old"}), b"x").unwrap();
        // a re-upload refreshed the TTL after the extraction started
        u.save(&json!({"sha256": sha, "expires_at": "new"}), b"x").unwrap();
        u.save_extraction(&sha, json!({"run_id": "r1"})).unwrap();
        assert_eq!(u.meta(&sha).unwrap(), Some(json!({"sha256": sha, "expires_at": "new", "extraction": {"run_id": "r1"}})));
        assert!(u.remove(&sha).unwrap());
        assert_eq!(u.save_extraction(&sha, json!({"run_id": "r2"})).unwrap_err().status, 404);
        assert!(!dir.join(format!("{sha}.meta")).exists(), "no orphan metadata");
        // metadata that outlives its content (an extraction rewrote it, or a delete raced the write) is gone too
        u.save(&json!({"sha256": sha, "extraction": {"run_id": "r3"}}), b"x").unwrap();
        std::fs::remove_file(dir.join(format!("{sha}.bin"))).unwrap();
        assert_eq!(u.meta(&sha).unwrap(), None);
        assert_eq!(u.save_extraction(&sha, json!({"run_id": "r4"})).unwrap_err().status, 404);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn files_past_their_ttl_are_deleted_on_access_and_by_the_sweep() {
        assert_eq!((ttl_days(None), ttl_days(Some("7")), ttl_days(Some("0")), ttl_days(Some("x"))), (90, 7, 90, 90));
        let dir = tmp();
        let s = FsStore::new(dir.clone(), Duration::from_secs(86_400)).unwrap();
        let old = SystemTime::now() - Duration::from_secs(2 * 86_400);
        let (a, b, c) = (format!("{}.bin", "a".repeat(64)), format!("{}.meta", "b".repeat(64)), format!("{}.bin", "c".repeat(64)));
        for n in [&a, &b, &c] {
            s.put(n, b"x").unwrap();
        }
        let tmp_file = format!(".{c}.00000000000000ff");
        for n in ["notes.txt", "x.bin", tmp_file.as_str()] {
            std::fs::write(dir.join(n), b"foreign").unwrap();
        }
        for n in [a.as_str(), b.as_str(), "notes.txt", "x.bin", tmp_file.as_str()] {
            std::fs::File::options().write(true).open(dir.join(n)).unwrap().set_modified(old).unwrap();
        }
        assert_eq!(s.get(&a).unwrap(), None, "expired on access");
        assert!(!dir.join(&a).exists());
        assert_eq!(s.sweep(), 2, "b and the stale temporary file are swept");
        assert!(dir.join("notes.txt").exists() && dir.join("x.bin").exists(), "old files the store did not write are kept");
        assert_eq!(s.get(&c).unwrap(), Some(b"x".to_vec()));
        let d = format!("{}.bin", "d".repeat(64));
        s.put(&d, b"x").unwrap();
        assert!(s.exists(&d).unwrap());
        std::fs::File::options().write(true).open(dir.join(&d)).unwrap().set_modified(old).unwrap();
        assert!(!s.exists(&d).unwrap() && !dir.join(&d).exists(), "exists deletes an expired file as get does");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(dir.join(&c)).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700, "created 0700");
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o750)).unwrap();
        }
        // an old link stays while its file does (another case re-uploaded it), and goes with it
        s.link(&"c".repeat(64), Some(&"1".repeat(64)), 5).unwrap();
        let link = dir.join(format!("{}.{}.link", "c".repeat(64), "1".repeat(64)));
        std::fs::File::options().write(true).open(&link).unwrap().set_modified(old).unwrap();
        assert_eq!((s.sweep(), s.links(&"1".repeat(64)).unwrap()), (0, vec![("c".repeat(64), 5)]));
        std::fs::File::options().write(true).open(dir.join(&c)).unwrap().set_modified(old).unwrap();
        drop(s);
        FsStore::new(dir.clone(), Duration::from_secs(86_400)).unwrap();
        assert!(!dir.join(&c).exists() && !link.exists(), "swept on start, with its link");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o750, "an existing directory is not chmodded");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_part_lives_a_day_and_belongs_to_its_uploader() {
        let dir = tmp();
        let s = FsStore::new(dir.clone(), Duration::from_secs(90 * 86_400)).unwrap();
        let sha = "a".repeat(64);
        let (old, new, file) = (part_name(&sha, "asha", 1), part_name(&sha, "ravi", 1), format!("{sha}.bin"));
        assert_ne!(old, new);
        for n in [&old, &new, &file] {
            s.put(n, b"x").unwrap();
        }
        for n in [&old, &file] {
            std::fs::File::options().write(true).open(dir.join(n)).unwrap().set_modified(SystemTime::now() - Duration::from_secs(2 * 86_400)).unwrap();
        }
        assert_eq!(s.sweep(), 1);
        assert!(!s.exists(&old).unwrap() && s.exists(&new).unwrap() && s.exists(&file).unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_range_is_one_span_inside_the_file() {
        for (h, want) in [("bytes=0-3", 0..4), ("bytes=8-", 8..10), ("bytes=9-99", 9..10), ("bytes=-4", 6..10), ("bytes=-99", 0..10), ("bytes=0-18446744073709551615", 0..10)] {
            assert_eq!(range(Some(h), 10), Ok(Some(want)), "{h}");
        }
        assert_eq!(range(None, 10), Ok(None));
        for h in ["bytes=10-", "bytes=5-4", "bytes=0-1,3-4", "bytes=-0", "bytes=-", "bytes=x-1", "items=0-1", ""] {
            assert_eq!(range(Some(h), 10), Err(()), "{h}");
        }
    }

    #[test]
    fn any_range_header_gives_a_span_inside_the_file_or_an_error() {
        crate::props::each(100_000, |r| {
            let size = [0, 1, 10, usize::MAX][r.gen_range(0..4)];
            let h = crate::props::soup(r, &["bytes=", "-", ",", "0", "1", "9", "10", "18446744073709551615", "18446744073709551616"]);
            if let Ok(got) = range(Some(&h), size) {
                let p = got.expect("a header was sent");
                assert!(p.start < p.end && p.end <= size, "{h:?} of {size}: {p:?}");
            }
            let (a, b) = (r.gen_range(0..500), r.gen_range(500..1000));
            assert_eq!(range(Some(&format!("bytes={a}-{b}")), 1000), Ok(Some(a..b + 1)));
            assert_eq!(range(Some(&format!("bytes=-{b}")), 1000), Ok(Some(1000 - b..1000)));
        });
    }

    #[tokio::test]
    async fn any_multipart_body_is_read_or_refused_and_a_well_formed_one_comes_back_byte_for_byte() {
        const PARTS: [&str; 10] = ["--b", "\r\n", "--", "--b--\r\n", "Content-Disposition: form-data; name=\"file\"; filename=\"a\"\r\n\r\n",
            "content-disposition: form-data; name=\"case_id\"\r\n\r\n", "Content-Disposition: ", "name=\"", "Content-Type: text/csv\r\n", "\u{0}"];
        let send = |body: Vec<u8>| Request::post("/?case_id=q").header("content-type", "multipart/form-data; boundary=b").body(Body::from(body)).unwrap();
        let mut r = crate::props::rng();
        for _ in 0..10_000 {
            let odd = crate::props::soup(&mut r, &PARTS);
            if let Err(e) = read_upload(send(odd.clone().into_bytes()), 100).await {
                assert!(matches!(e.status, 413 | 422), "{} for {odd:?}", e.status);
            }
            // any bytes, with the start of a boundary among them
            let mut file: Vec<u8> = (0..r.gen_range(0..200)).map(|_| r.gen()).collect();
            file.extend(b"\r\n--");
            let mut body = b"--b\r\nContent-Disposition: form-data; name=\"file\"\r\n\r\n".to_vec();
            body.extend(&file);
            body.extend(b"\r\n--b\r\nContent-Disposition: form-data; name=\"case_id\"\r\n\r\nc1\r\n--b--\r\n");
            let (got, _, case) = read_upload(send(body), 1000).await.map_err(|e| e.detail).unwrap();
            assert_eq!((got, case.as_deref()), (file, Some("c1")));
        }
    }

    #[test]
    fn r2_needs_all_its_variables_and_an_error_shows_no_value() {
        let with = |given: &'static [(&str, &str)]| r2_client(|k| given.iter().find(|(n, _)| *n == k).map(|(_, v)| v.to_string())).map(|_| ());
        let e = with(&[("RUSETECT_R2_ENDPOINT", "https://acc.r2.cloudflarestorage.com"), ("RUSETECT_R2_SECRET_ACCESS_KEY", "hush")]).unwrap_err();
        assert_eq!(e, "needs RUSETECT_R2_BUCKET, RUSETECT_R2_ACCESS_KEY_ID");
        let all: &'static [_] = &[("RUSETECT_R2_ENDPOINT", "http://hush.example"), ("RUSETECT_R2_BUCKET", "b"), ("RUSETECT_R2_ACCESS_KEY_ID", "hush"), ("RUSETECT_R2_SECRET_ACCESS_KEY", "hush")];
        assert!(!with(all).unwrap_err().contains("hush"));
    }

    #[test]
    fn a_store_that_cannot_be_used_says_why_and_a_demo_gets_no_r2() {
        let with = |store: &'static str, demo: bool| backend(|k| match k {
            "RUSETECT_UPLOAD_STORE" => Some(store.to_string()).filter(|s| !s.is_empty()),
            "RUSETECT_R2_ENDPOINT" => Some("https://acc.r2.cloudflarestorage.com".into()),
            k => k.starts_with("RUSETECT_R2_").then(|| "x".into()),
        }, demo, None, Duration::from_secs(1)).map(|b| b.map(|b| b.1));
        assert_eq!((with("", true), with("r2", false)), (Ok(None), Ok(Some("r2"))));
        assert!(with("r2", true).unwrap_err().contains("RUSETECT_DEMO"));
        assert!(with("redis", false).unwrap_err().contains("REDIS_URL"));
        assert_eq!(with("R2 hush", false).unwrap_err(), "RUSETECT_UPLOAD_STORE is neither redis nor r2", "no value in it");
    }

    #[test]
    fn the_redis_backend_sets_a_ttl() {
        let Some(srv) = crate::live::tests::server() else { return };
        let live = crate::live::Live::redis(&srv.1, "ev:").unwrap();
        let d = live.redis.clone().unwrap();
        let s = RedisStore::new(d.clone(), Duration::from_secs(3 * 86_400));
        s.put("x.bin", b"sealed").unwrap();
        assert_eq!(s.get("x.bin").unwrap(), Some(b"sealed".to_vec()));
        let ttl: i64 = d.with_con(|c| redis::cmd("TTL").arg("ev:evidence:x.bin").query(c)).unwrap();
        assert!(ttl > 2 * 86_400 && ttl <= 3 * 86_400, "{ttl}");
        // expiry: a short TTL passes and the key is gone
        let part = part_name(&"a".repeat(64), "asha", 1);
        s.put(&part, b"p").unwrap();
        let ttl: i64 = d.with_con(|c| redis::cmd("TTL").arg(format!("ev:evidence:{part}")).query(c)).unwrap();
        assert!(ttl > 0 && ttl <= PART_TTL.as_secs() as i64, "a part lives a day: {ttl}");
        let short = RedisStore::new(d, Duration::from_secs(1));
        short.put("y.bin", b"z").unwrap();
        std::thread::sleep(Duration::from_millis(2100));
        assert_eq!(short.get("y.bin").unwrap(), None);
        assert!(s.exists("x.bin").unwrap() && !short.exists("y.bin").unwrap());
        assert!(s.delete("x.bin").unwrap() && !s.delete("x.bin").unwrap());
        // case links, seen by another instance: kept per case, alive as long as the file, removed with it
        let u = |s: RedisStore| Uploads::new(Arc::new(s), Some([1u8; 32]), "redis", REDIS_MAX, Duration::from_secs(3 * 86_400));
        let store = || RedisStore::new(live.redis.clone().unwrap(), Duration::from_secs(3 * 86_400));
        let (a, b) = (u(store()), u(store()));
        let (sha, other) = ("a".repeat(64), "b".repeat(64));
        for (sha, at) in [(&sha, "2026-01-01T00:00:00Z"), (&other, "2026-01-01T00:00:00Z")] {
            let m = json!({"sha256": sha, "uploaded_at": at});
            a.save(&m, sha.as_bytes()).unwrap();
            a.link(&m, Some("C-1")).unwrap();
        }
        let shas = |u: &Uploads, c: &str| u.for_case(c, 0, 9).unwrap().files.iter().map(|m| m["sha256"].as_str().unwrap().to_string()).collect::<std::collections::BTreeSet<_>>();
        assert_eq!(shas(&b, "C-1"), [sha.clone(), other.clone()].into());
        let case_key = format!("ev:evidence:case:{}", case_hash("C-1"));
        let ttl = |k: &str| live.redis.as_ref().unwrap().with_con(|c| redis::cmd("TTL").arg(k).query::<i64>(c)).unwrap();
        live.redis.as_ref().unwrap().with_con(|c| redis::cmd("EXPIRE").arg(&case_key).arg(60).query::<i64>(c)).unwrap();
        b.link(&json!({"sha256": sha}), Some("C-2")).unwrap();
        assert!(ttl(&case_key) > 2 * 86_400 && ttl(&format!("ev:evidence:case:{}", case_hash("C-2"))) > 2 * 86_400, "a re-upload elsewhere keeps the first link alive");
        assert_eq!(shas(&a, "C-2"), [sha.clone()].into());
        assert!(b.remove(&sha).unwrap());
        assert_eq!((shas(&a, "C-1"), shas(&a, "C-2")), ([other].into(), [].into()));
        assert_eq!(ttl(&format!("ev:evidence:{sha}.cases")), -2, "no link set left behind");
    }
}
