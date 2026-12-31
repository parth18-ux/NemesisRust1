//! Reading what a pilot hands over. A file that is not exactly what it should be is refused, with the line: a review budget compared
//! on half a file would look like a result.
use chrono::{DateTime, Datelike, NaiveDate, NaiveTime, SecondsFormat, TimeDelta, Timelike, Utc};
use rusetect::pyfmt::{py_float_str, py_strip};
use std::collections::HashMap;

/// 2026-08-01
pub fn day(s: &str) -> Option<NaiveDate> {
    let digits = |r: std::ops::Range<usize>| s.get(r).filter(|d| d.bytes().all(|b| b.is_ascii_digit()))?.parse::<u32>().ok();
    if s.len() != 10 || s.get(4..5) != Some("-") || s.get(7..8) != Some("-") {
        return None;
    }
    NaiveDate::from_ymd_opt(digits(0..4)? as i32, digits(5..7)?, digits(8..10)?).filter(|d| d.year() > 0)
}

/// `2026-08-01 10:00`, with optional seconds, a fraction (cut at microseconds) and an offset (`Z`, `+05:30`, `+0530`). The webhook
/// accepts timestamps without a time zone; pilot exports use UTC.
pub fn timestamp(s: &str) -> Option<DateTime<Utc>> {
    let date = day(s.get(..10)?)?;
    let mut rest = s[10..].chars();
    rest.next()?; // "T" or a space
    let rest = rest.as_str();
    let (time, offset) = match rest.find(['Z', '+', '-']) {
        Some(i) => rest.split_at(i),
        None => (rest, "Z"),
    };
    let two = |s: &str| if s.len() == 2 && s.bytes().all(|b| b.is_ascii_digit()) { s.parse::<u32>().ok() } else { None };
    let (clock, micros) = match time.split_once(['.', ',']) {
        Some((clock, f)) if clock.len() == 8 && !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => (clock, format!("{f:0<6}")[..6].parse().ok()?),
        Some(_) => return None,
        None => (time, 0),
    };
    let parts: Vec<u32> = clock.split(':').map(two).collect::<Option<_>>()?;
    let (h, m, sec) = match parts[..] {
        [h] => (h, 0, 0),
        [h, m] => (h, m, 0),
        [h, m, sec] => (h, m, sec),
        _ => return None,
    };
    let east = match offset.split_at(1) {
        ("Z", "") => 0,
        (sign, o) if sign != "Z" => {
            let (h, m) = match o.len() {
                2 => (two(o)?, 0),
                4 => (two(o.get(..2)?)?, two(o.get(2..)?)?),
                5 if o.get(2..3) == Some(":") => (two(o.get(..2)?)?, two(o.get(3..)?)?),
                _ => return None,
            };
            if h > 23 || m > 59 {
                return None;
            }
            i64::from(h * 60 + m) * if sign == "-" { -1 } else { 1 }
        }
        _ => return None,
    };
    let local = date.and_time(NaiveTime::from_hms_micro_opt(h, m, sec, micros)?);
    Some(local.checked_sub_signed(TimeDelta::minutes(east))?.and_utc())
}

/// As the reports write it: 2026-08-01T10:00:00+00:00
pub fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(if t.nanosecond() == 0 { SecondsFormat::Secs } else { SecondsFormat::Micros }, false)
}

pub fn score(s: &str) -> Result<f64, String> {
    // + 0.0: minus zero is zero, also in an order
    py_float_str(s).map(|x| x + 0.0).filter(|x| x.is_finite()).ok_or_else(|| format!("expected a finite score, not {s:?}"))
}

pub fn blank(s: &str) -> bool {
    py_strip(s).is_empty()
}

pub fn read_text(path: &str) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let text = String::from_utf8(bytes).map_err(|_| format!("{path} is not UTF-8 text"))?;
    Ok(text.strip_prefix('\u{feff}').map(String::from).unwrap_or(text))
}

/// The fields of one line of a CSV file whose fields hold no line breaks; an unclosed quote then costs an error and not the lines after it.
pub fn fields(line: &str) -> Result<Vec<String>, &'static str> {
    let mut records = Records { rest: line.chars().peekable(), line: 0 };
    let fields = match records.next() {
        None => vec![],
        Some(Ok((_, fields))) => fields,
        Some(Err((_, "unexpected end of data"))) => return Err("a quote is not closed on this line"),
        Some(Err((_, why))) => return Err(why),
    };
    // a carriage return without a newline ends a record too
    if records.rest.peek().is_some() || records.line > 1 { Err("a line break inside the line") } else { Ok(fields) }
}

/// The records of a CSV text, each with the number of its last line. Strict: a quote that is not closed, or that is followed by
/// something else than a comma or the end of the line, is an error (number of the line, reason).
struct Records<'a> {
    rest: std::iter::Peekable<std::str::Chars<'a>>,
    line: usize,
}

impl Iterator for Records<'_> {
    type Item = Result<(usize, Vec<String>), (usize, &'static str)>;

    fn next(&mut self) -> Option<Self::Item> {
        self.rest.peek()?;
        self.line += 1;
        let (mut fields, mut field, mut quoted, mut any) = (vec![], String::new(), false, false);
        loop {
            // the start of a field
            if field.is_empty() && !quoted && self.rest.peek() == Some(&'"') {
                self.rest.next();
                (quoted, any) = (true, true);
                loop {
                    match self.rest.next() {
                        None => return Some(Err((self.line, "unexpected end of data"))),
                        Some('"') if self.rest.peek() == Some(&'"') => field.extend(self.rest.next()),
                        Some('"') => break,
                        Some(c) => {
                            // a line inside the quotes; "\r\n" is one, and a text that ends here has no further line
                            if (c == '\n' || c == '\r' && self.rest.peek() != Some(&'\n')) && self.rest.peek().is_some() {
                                self.line += 1;
                            }
                            field.push(c);
                        }
                    }
                }
                if !matches!(self.rest.peek(), None | Some(',' | '\r' | '\n')) {
                    return Some(Err((self.line, "',' expected after '\"'")));
                }
            }
            match self.rest.next() {
                Some(',') => {
                    fields.push(std::mem::take(&mut field));
                    (quoted, any) = (false, true);
                }
                end @ (None | Some('\n' | '\r')) => {
                    if end == Some('\r') {
                        self.rest.next_if_eq(&'\n');
                    }
                    if any {
                        fields.push(field);
                    }
                    return Some(Ok((self.line, fields)));
                }
                Some(c) => {
                    field.push(c);
                    any = true;
                }
            }
        }
    }
}

/// A row of a CSV file by column name.
pub struct Row<'a>(HashMap<&'a str, String>);

impl Row<'_> {
    pub fn get(&self, column: &str) -> &str {
        self.0.get(column).map_or("", String::as_str)
    }
}

/// What `parse` makes of each row, by event_id.
pub fn read_csv<T>(path: &str, columns: &[&str], parse: impl Fn(&Row) -> Result<T, String>) -> Result<HashMap<String, T>, String> {
    let text = read_text(path)?;
    let at = |line: usize, why: &str| format!("{path}, line {line}: {why}");
    let mut records = Records { rest: text.chars().peekable(), line: 0 };
    let mut next = || records.next().transpose().map_err(|(line, why)| at(line, &format!("invalid CSV syntax: {why}")));
    let header = next()?.map(|(_, fields)| fields).unwrap_or_default();
    if header.iter().enumerate().any(|(i, name)| header[..i].contains(name)) {
        return Err(format!("duplicate CSV header in {path}"));
    }
    if !columns.iter().all(|c| header.iter().any(|h| h == c)) {
        return Err(format!("expected columns {} in {path}", columns.join(", ")));
    }
    let mut values = HashMap::new();
    while let Some((line, fields)) = next()? {
        if fields.is_empty() {
            continue;
        }
        if fields.len() != header.len() {
            return Err(at(line, "row has extra or missing fields"));
        }
        let row = Row(header.iter().map(String::as_str).zip(fields).collect());
        let id = row.get("event_id").to_string();
        if blank(&id) || values.contains_key(&id) {
            return Err(at(line, "empty or duplicate event_id"));
        }
        values.insert(id, parse(&row).map_err(|why| at(line, &why))?);
    }
    Ok(values)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A file that is gone after the test.
    pub struct File(pub String);

    impl File {
        pub fn new(text: &str) -> File {
            static N: AtomicUsize = AtomicUsize::new(0);
            let name = format!("rusetect-pilot-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
            let path = std::env::temp_dir().join(name).to_string_lossy().into_owned();
            std::fs::write(&path, text).unwrap();
            File(path)
        }
    }

    impl Drop for File {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn times() {
        for (s, want) in [
            ("2026-08-01 10:00", "2026-08-01T10:00:00+00:00"),
            ("2026-08-01T10:00:05Z", "2026-08-01T10:00:05+00:00"),
            ("2026-08-01T00:30:00+05:30", "2026-07-31T19:00:00+00:00"),
            ("2026-08-01T10:00:00.1234567-0100", "2026-08-01T11:00:00.123456+00:00"),
            ("2026-08-01 10", "2026-08-01T10:00:00+00:00"),
        ] {
            assert_eq!(timestamp(s).map(iso).as_deref(), Some(want), "{s}");
        }
        for s in ["", "2026-08-01", "2026-08-01 ", "2026-02-30 10:00", "2026-08-01 24:01", "2026-08-01 1:00", "2026-08-01 10:00+5", "2026-08-01 10:00Zx",
            "01/08/2026 10:00", "2026-08-01 10:00.5", "2026-08-01 10:00:60", "é026-08-01 10:00"] {
            assert_eq!(timestamp(s), None, "{s}");
        }
    }

    fn served(text: &str) -> Result<HashMap<String, f64>, String> {
        let f = File::new(text);
        read_csv(&f.0, &["event_id", "served"], |row| score(row.get("served"))).map_err(|e| e.replace(&f.0, "FILE"))
    }

    #[test]
    fn a_damaged_csv_is_refused_with_its_line() {
        for (text, want) in [
            ("event_id,served,served\ne1,0,999\n", "duplicate CSV header in FILE"),
            ("event_id\ne1\n", "expected columns event_id, served in FILE"),
            ("", "expected columns event_id, served in FILE"),
            ("event_id,served\ne1,0,999\n", "FILE, line 2: row has extra or missing fields"),
            ("event_id,served,extra\ne1,0\n", "FILE, line 2: row has extra or missing fields"),
            ("event_id,\"served", "FILE, line 1: invalid CSV syntax: unexpected end of data"),
            ("event_id,served\ne1,\"0.75", "FILE, line 2: invalid CSV syntax: unexpected end of data"),
            ("event_id,served\ne1,\"0.7\"5\n", "FILE, line 2: invalid CSV syntax: ',' expected after '\"'"),
            ("event_id,served\ne1,0\ne1,1\n", "FILE, line 3: empty or duplicate event_id"),
            ("event_id,served\n ,0\n", "FILE, line 2: empty or duplicate event_id"),
            ("event_id,served\n\"a\nb\",0\ne2,nan\n", "FILE, line 4: expected a finite score, not \"nan\""),
        ] {
            assert_eq!(served(text).unwrap_err(), want, "{text}");
        }
    }

    #[test]
    fn valid_quoting_blank_lines_and_line_ends_are_read() {
        let want = HashMap::from([("event,one".to_string(), 0.75), ("a \"b\"".to_string(), 1.0)]);
        for end in ["\n", "\r\n", "\r"] {
            let text = "\u{feff}event_id,served\n\n\"event,one\",\"0.75\"\n\"a \"\"b\"\"\",1".replace('\n', end);
            assert_eq!(served(&text).unwrap(), want);
        }
        assert_eq!(served("event_id,served\na\"b,1\n").unwrap(), HashMap::from([("a\"b".to_string(), 1.0)]));
    }
}
