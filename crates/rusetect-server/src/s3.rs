//! The few S3 calls evidence uploads need on Cloudflare R2 (docs/EVIDENCE_UPLOADS.md): put, get, head, delete and
//! ListObjectsV2, with the bucket in the path and AWS Signature Version 4. The calls block, so they are made from the
//! blocking pool only. An error names the status and the S3 error code, never the answer's body, which can quote the
//! signed request.
use axum::body::Bytes;
use axum::http::HeaderMap;
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use reqwest::{Method, Url};
use sha2::{Digest, Sha256};
use std::io::{self, Read};
use std::time::Duration;

/// Largest answer read whole: a stored 25 MB file with its nonce and tag, or a page of 1,000 names.
const MAX_ANSWER: u64 = 32 << 20;

pub struct S3 {
    http: reqwest::blocking::Client,
    /// `https://host`, without a path
    endpoint: String,
    host: String,
    bucket: String,
    key_id: String,
    secret: String,
    region: &'static str,
}

/// Percent-encoded as Signature Version 4 wants it: everything but unreserved characters and `keep`.
fn encode(s: &str, keep: &str) -> String {
    s.bytes().map(|b| match b as char {
        c if c.is_ascii_alphanumeric() || "-_.~".contains(c) || keep.contains(c) => c.to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}

fn hmac(key: &[u8], msg: &str) -> Vec<u8> {
    let mut m = Hmac::<Sha256>::new_from_slice(key).expect("HMAC takes any key length");
    m.update(msg.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// The text of the first `<tag>` in `xml`, unescaped.
fn tag(xml: &str, tag: &str) -> Option<String> {
    let t = xml.split_once(&format!("<{tag}>"))?.1.split_once(&format!("</{tag}>"))?.0;
    Some(t.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&#39;", "'").replace("&amp;", "&"))
}

/// The objects of a ListObjectsV2 answer with the time each was last written, and whether more follow; None when it is not one.
fn page(xml: &str) -> Option<(Vec<(String, DateTime<Utc>)>, bool)> {
    let (_, xml) = xml.split_once("<ListBucketResult")?;
    let objects = xml.split("<Contents>").skip(1).map(|o| {
        Some((tag(o, "Key")?, DateTime::parse_from_rfc3339(&tag(o, "LastModified")?).ok()?.to_utc()))
    }).collect::<Option<Vec<_>>>()?;
    Some((objects, tag(xml, "IsTruncated").as_deref() == Some("true")))
}

fn odd(what: &str) -> io::Error {
    io::Error::other(format!("the object store's answer {what}"))
}

/// When the object was last written; an answer that does not say is an error, since the retention goes by it.
fn modified(h: &HeaderMap) -> io::Result<DateTime<Utc>> {
    h.get("last-modified").and_then(|v| DateTime::parse_from_rfc2822(v.to_str().ok()?).ok()).map(|t| t.to_utc()).ok_or_else(|| odd("has no Last-Modified"))
}

impl S3 {
    /// `endpoint` is the account's S3 address without the bucket. https only, except to this machine (tests). The error
    /// names no value, in case a secret was put in the wrong variable.
    pub fn new(endpoint: &str, bucket: &str, key_id: &str, secret: &str) -> Result<S3, String> {
        let u = Url::parse(endpoint).ok().filter(|u| rusetect_ai::config::selfhosted_url_ok(endpoint) && u.path() == "/" && u.query().is_none() && u.username().is_empty())
            .ok_or("the endpoint must be https://<account>.r2.cloudflarestorage.com, without the bucket")?;
        let host = u.host_str().unwrap_or_default().to_string() + &u.port().map(|p| format!(":{p}")).unwrap_or_default();
        // no redirects: a signed request goes to the configured host only
        let http = reqwest::blocking::Client::builder().connect_timeout(Duration::from_secs(5)).timeout(Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none()).build().map_err(|e| format!("no HTTP client ({e})"))?;
        Ok(S3 { http, endpoint: format!("{}://{host}", u.scheme()), host, bucket: bucket.into(), key_id: key_id.into(), secret: secret.into(), region: "auto" })
    }

    /// The Authorization header (Signature Version 4) for a request that signs the host, the body's SHA-256 and the
    /// date `at` (`20130524T000000Z`). `path` and `query` are as sent: encoded, and the query sorted by name.
    fn authorization(&self, method: &str, path: &str, query: &str, body_sha: &str, at: &str) -> String {
        const SIGNED: &str = "host;x-amz-content-sha256;x-amz-date";
        let request = format!("{method}\n{path}\n{query}\nhost:{}\nx-amz-content-sha256:{body_sha}\nx-amz-date:{at}\n\n{SIGNED}\n{body_sha}", self.host);
        let (day, region) = (&at[..8], self.region);
        let scope = format!("{day}/{region}/s3/aws4_request");
        let to_sign = format!("AWS4-HMAC-SHA256\n{at}\n{scope}\n{}", hex::encode(Sha256::digest(request.as_bytes())));
        let key = [day, region, "s3", "aws4_request"].iter().fold(format!("AWS4{}", self.secret).into_bytes(), |k, part| hmac(&k, part));
        format!("AWS4-HMAC-SHA256 Credential={}/{scope},SignedHeaders={SIGNED},Signature={}", self.key_id, hex::encode(hmac(&key, &to_sign)))
    }

    /// The headers and body of a 2xx answer, None on 404.
    fn send(&self, method: Method, key: &str, query: &str, body: &[u8]) -> io::Result<Option<(HeaderMap, Vec<u8>)>> {
        let path = encode(&if key.is_empty() { format!("/{}", self.bucket) } else { format!("/{}/{key}", self.bucket) }, "/");
        let (at, body_sha) = (Utc::now().format("%Y%m%dT%H%M%SZ").to_string(), hex::encode(Sha256::digest(body)));
        let auth = self.authorization(method.as_str(), &path, query, &body_sha, &at);
        let url = format!("{}{path}{}{query}", self.endpoint, if query.is_empty() { "" } else { "?" });
        let body = Bytes::copy_from_slice(body);
        let call = || self.http.request(method.clone(), &url).header("x-amz-content-sha256", &body_sha).header("x-amz-date", &at)
            .header("authorization", &auth).body(body.clone()).send();
        // a warm function instance outlives idle connections; every call here can be repeated, so try once more
        let r = call().or_else(|e| if e.is_timeout() { Err(e) } else { call() }).map_err(io::Error::other)?;
        let (status, headers) = (r.status(), r.headers().clone());
        let mut out = vec![];
        r.take(MAX_ANSWER + 1).read_to_end(&mut out)?;
        if status == 404 {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(odd(&format!("was {status} {}", tag(&String::from_utf8_lossy(&out), "Code").unwrap_or_default())));
        }
        if out.len() as u64 > MAX_ANSWER {
            return Err(odd("is too large"));
        }
        Ok(Some((headers, out)))
    }

    pub fn put(&self, key: &str, data: &[u8]) -> io::Result<()> {
        self.send(Method::PUT, key, "", data)?.map(|_| ()).ok_or_else(|| odd("was 404: is the bucket's name right?"))
    }

    /// An object and when it was last written, None when there is none.
    pub fn get(&self, key: &str) -> io::Result<Option<(Vec<u8>, DateTime<Utc>)>> {
        self.send(Method::GET, key, "", b"")?.map(|(h, b)| Ok((b, modified(&h)?))).transpose()
    }

    /// When an object was last written, None when there is none.
    pub fn head(&self, key: &str) -> io::Result<Option<DateTime<Utc>>> {
        self.send(Method::HEAD, key, "", b"")?.map(|(h, _)| modified(&h)).transpose()
    }

    pub fn delete(&self, key: &str) -> io::Result<()> {
        self.send(Method::DELETE, key, "", b"").map(|_| ())
    }

    /// One page (at most 1,000) of the objects whose key starts with `prefix` and comes after `after`, in key order,
    /// with the time each was last written; and whether more follow.
    pub fn list(&self, prefix: &str, after: &str) -> io::Result<(Vec<(String, DateTime<Utc>)>, bool)> {
        let start = if after.is_empty() { String::new() } else { format!("&start-after={}", encode(after, "")) };
        let (_, b) = self.send(Method::GET, "", &format!("list-type=2&prefix={}{start}", encode(prefix, "")), b"")?
            .ok_or_else(|| odd("was 404: is the bucket's name right?"))?;
        String::from_utf8(b).ok().and_then(|xml| page(&xml)).ok_or_else(|| odd("is not a list"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::Rng;

    /// The two examples AWS publishes that sign exactly the headers this client signs: "GET Bucket Lifecycle" and
    /// "Get Bucket (List Objects)", in the S3 API reference (sig-v4-header-based-auth.html). The host is written in two
    /// pieces because the source check for the project's old names (tests/api.rs) matches part of it.
    #[test]
    fn the_signature_matches_the_examples_aws_publishes() {
        let mut s = S3::new(concat!("https://examplebucket.s3.ama", "zonaws.com"), "", "AKIAIOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY").unwrap();
        s.region = "us-east-1";
        let empty = hex::encode(Sha256::digest(b""));
        for (query, sig) in [("lifecycle=", "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543"),
                             ("max-keys=2&prefix=J", "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7")] {
            assert_eq!(s.authorization("GET", "/", query, &empty, "20130524T000000Z"),
                       format!("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;x-amz-content-sha256;x-amz-date,Signature={sig}"));
        }
    }

    #[test]
    fn only_an_https_endpoint_without_a_bucket_is_taken_and_no_value_is_echoed() {
        let ok = |e: &str| S3::new(e, "b", "id", "secret").map(|s| s.host);
        assert_eq!(ok("https://acc.r2.cloudflarestorage.com").unwrap(), "acc.r2.cloudflarestorage.com");
        assert_eq!(ok("https://acc.eu.r2.cloudflarestorage.com/").unwrap(), "acc.eu.r2.cloudflarestorage.com");
        assert_eq!(ok("http://127.0.0.1:9000").unwrap(), "127.0.0.1:9000", "this machine only");
        for bad in ["http://acc.r2.cloudflarestorage.com", "https://acc.r2.cloudflarestorage.com/bucket", "https://me@acc.r2.cloudflarestorage.com", "SECRETVALUE"] {
            assert!(!ok(bad).unwrap_err().contains("SECRETVALUE"), "{bad}");
        }
    }

    #[test]
    fn names_are_encoded_for_the_signature_and_unescaped_from_a_list() {
        assert_eq!(encode("/b/a:evidence/x~1", "/"), "/b/a%3Aevidence/x~1");
        assert_eq!(encode("a:b/ü&", ""), "a%3Ab%2F%C3%BC%26");
        assert_eq!(tag("<Contents><Key>a&amp;lt;b&lt;/c</Key></Contents>", "Key").as_deref(), Some("a&lt;b</c"));
    }

    #[test]
    fn any_list_answer_is_read_or_refused_and_every_name_comes_back_as_it_was_sent() {
        const XML: [&str; 14] = ["<ListBucketResult", "<ListBucketResult>", "<Contents>", "</Contents>", "<Key>", "</Key>", "<LastModified>", "</LastModified>",
            "2026-01-02T03:04:05.000Z", "<IsTruncated>", "true", "</IsTruncated>", "&amp;", "&lt;"];
        crate::props::each(30_000, |r| {
            let _ = page(&crate::props::soup(r, &XML));
            let names: Vec<String> = (0..r.gen_range(0..4)).map(|_| crate::props::soup(r, &XML)).collect();
            let more = r.gen::<bool>();
            let objects: String = names.iter().map(|n| {
                let n = n.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
                format!("<Contents><Key>{n}</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents>")
            }).collect();
            let (got, truncated) = page(&format!("<ListBucketResult><IsTruncated>{more}</IsTruncated>{objects}</ListBucketResult>")).unwrap();
            assert_eq!((got.into_iter().map(|o| o.0).collect::<Vec<_>>(), truncated), (names, more));
        });
    }
}
