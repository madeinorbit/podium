//! Program Status Protocol, OSC 7501 revision 0.4. The only bytes allowed back
//! into the pty are REPLY. Pictures contain only validated, reconstructed reports.

use std::collections::VecDeque;

/// WELCOME bit 1: a screen that retains status, even with replies disabled.
pub const FEATURE_STATUS: u8 = 2;
pub const REPLY: &[u8] =
    b"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";
const PREFIX: &[u8] = b"\x1b]7501;";
const MAX_SEQUENCE: usize = 4096;
const MAX_RECORDS: usize = 256;
const MAX_MSG: usize = 2048;

#[derive(Default)]
pub struct StatusRecords(VecDeque<Record>);

struct Record {
    id: Vec<u8>,
    transient: bool,
    sequence: Vec<u8>,
}

impl StatusRecords {
    /// Called only at a possible terminator in the screen's existing parser.
    /// ESC can interrupt another sequence, so look at the final escape.
    pub fn observe(&mut self, sequence: &[u8]) -> bool {
        if sequence.ends_with(b"\x1bc") {
            self.0.clear();
            return false;
        }
        let Some(content) = sequence
            .strip_suffix(b"\x07")
            .or_else(|| sequence.strip_suffix(b"\x1b\\"))
        else {
            return false;
        };
        let Some(start) = content.iter().rposition(|&b| b == 0x1b) else {
            return false;
        };
        let osc = &content[start..];
        if osc == b"\x1b]133;A" || osc.starts_with(b"\x1b]133;A;") {
            self.prompt_or_exit();
        } else if sequence.len() - start <= MAX_SEQUENCE
            && let Some(body) = osc.strip_prefix(PREFIX)
        {
            return self.take(body);
        }
        false
    }

    /// The bytes after "7501;" without the terminator. Only the exact question
    /// requests a reply. A bad report cannot partially change an existing record.
    pub fn take(&mut self, body: &[u8]) -> bool {
        if body == b"?" {
            return true;
        }
        // BEL is the shortest possible terminator.
        if body.len() > MAX_SEQUENCE - PREFIX.len() - 1 {
            return false;
        }
        let Some(report) = Report::parse(body) else {
            return false;
        };
        let id = report.id;
        if report.state == b"clear" {
            self.0.retain(|r| {
                !id.is_empty()
                    && r.id != id
                    && !r
                        .id
                        .strip_prefix(id)
                        .is_some_and(|rest| rest.starts_with(b"/"))
            });
            return false;
        }

        // Oldest update first, including updates whose values did not change.
        if let Some(i) = self.0.iter().position(|r| r.id == id) {
            self.0.remove(i);
        } else if self.0.len() == MAX_RECORDS {
            self.0.pop_front();
        }
        self.0.push_back(report.record());
        false
    }

    pub fn prompt_or_exit(&mut self) {
        self.0.retain(|r| !r.transient);
    }

    /// Parent first, so that readers can resolve inherited app names. Only
    /// explicit fields go on the wire, so replacing a parent still takes effect.
    pub fn write_to(&self, out: &mut Vec<u8>) {
        if self.0.is_empty() {
            return;
        }
        let mut records: Vec<_> = self.0.iter().collect();
        records.sort_by_key(|r| r.id.len());
        for r in records {
            out.extend_from_slice(&r.sequence);
        }
    }
}

#[derive(Default)]
struct Report<'a> {
    state: &'a [u8],
    id: &'a [u8],
    kind: &'a [u8],
    app: &'a [u8],
    progress: &'a [u8],
    msg: Option<&'a [u8]>,
    title: Option<&'a [u8]>,
}

fn segment(s: &[u8]) -> bool {
    (1..=32).contains(&s.len())
        && s.iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'+' | b'-'))
}

impl<'a> Report<'a> {
    fn parse(body: &'a [u8]) -> Option<Self> {
        let mut r = Self::default();
        for pair in body.split(|&b| b == b':') {
            let Some(eq) = pair.iter().position(|&b| b == b'=') else {
                continue;
            };
            let key = pair[..eq].trim_ascii();
            let value = pair[eq + 1..].trim_ascii();
            if key.len() > 16 {
                return None;
            }
            match key {
                b"id" => {
                    if value.len() > 128
                        || value.split(|&b| b == b'/').count() > 8
                        || !value.split(|&b| b == b'/').all(segment)
                    {
                        return None;
                    }
                    r.id = value;
                }
                b"msg" | b"title" => {
                    let msg = key == b"msg";
                    if !valid_text(value, if msg { MAX_MSG } else { 192 }) {
                        return None;
                    }
                    if msg {
                        r.msg = Some(value)
                    } else {
                        r.title = Some(value)
                    }
                }
                b"app" if value.len() > 32 => return None,
                // Malformed pairs are skipped, unknown keys ignored. Last wins.
                _ if !value.iter().all(|&b| {
                    b.is_ascii_alphanumeric()
                        || matches!(b, b'_' | b'.' | b',' | b'+' | b'/' | b'=' | b'-')
                }) =>
                {
                    continue;
                }
                b"state" => r.state = value,
                b"kind" => r.kind = value,
                b"app" => r.app = value,
                b"progress" => r.progress = value,
                _ => {}
            }
        }
        matches!(
            r.state,
            b"idle" | b"working" | b"done" | b"blocked" | b"error" | b"clear"
        )
        .then_some(r)
    }

    fn record(self) -> Record {
        let transient = matches!(self.state, b"working" | b"blocked");
        let mut sequence = [PREFIX, b"state=", self.state].concat();
        let mut add = |key: &[u8], value: &[u8]| {
            sequence.extend_from_slice(key);
            sequence.extend_from_slice(value);
        };
        if !self.id.is_empty() {
            add(b":id=", self.id);
        }
        if self.state == b"blocked" && matches!(self.kind, b"permission" | b"question" | b"auth") {
            add(b":kind=", self.kind);
        }
        if segment(self.app) {
            add(b":app=", self.app);
        }
        if transient
            && self.progress.iter().all(u8::is_ascii_digit)
            && let Ok(n @ 0..=100) = std::str::from_utf8(self.progress)
                .unwrap_or_default()
                .parse::<u8>()
        {
            add(b":progress=", n.to_string().as_bytes());
        }
        if let Some(value) = self.title {
            add(b":title=", value);
        }
        if let Some(value) = self.msg {
            add(b":msg=", value);
        }
        sequence.extend_from_slice(b"\x1b\\");
        debug_assert!(sequence.len() <= MAX_SEQUENCE);
        Record {
            id: self.id.to_vec(),
            transient,
            sequence,
        }
    }
}

/// Validate standard base64 with optional padding into a fixed scratch buffer.
/// Reject incomplete sextets, non-zero trailing bits and non-single-line UTF-8.
/// Only the original, safe base64 is retained in the picture.
fn valid_text(value: &[u8], limit: usize) -> bool {
    if value.len() > limit.div_ceil(3) * 4 {
        return false;
    }
    let data = value
        .strip_suffix(b"==")
        .or_else(|| value.strip_suffix(b"="))
        .unwrap_or(value);
    let len = data.len() * 6 / 8;
    if (data.len() != value.len() && value.len() % 4 != 0) || data.len() % 4 == 1 || len > limit {
        return false;
    }
    let mut decoded = [0; MAX_MSG];
    let (mut bits, mut pending, mut used) = (0u16, 0, 0);
    for &b in data {
        let digit = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return false,
        };
        bits = bits << 6 | u16::from(digit);
        pending += 6;
        if pending >= 8 {
            pending -= 8;
            decoded[used] = (bits >> pending) as u8;
            used += 1;
            bits &= (1 << pending) - 1;
        }
    }
    bits == 0 && std::str::from_utf8(&decoded[..used]).is_ok_and(|s| !s.contains(char::is_control))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn replay(records: &StatusRecords) -> String {
        let mut out = Vec::new();
        records.write_to(&mut out);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn replace_the_whole_record_and_clear_only_the_addressed_subtree() {
        let mut r = StatusRecords::default();
        r.take(b"state=working:id=a/b");
        r.take(b"state=done:id=aa");
        r.take(b"state=blocked:id=a:kind=auth:msg=YQ==:title=Yg:app=cli");
        r.take(b"state=working:id=a");
        r.take(b"state=idle");
        assert_eq!(
            replay(&r),
            "\x1b]7501;state=idle\x1b\\\x1b]7501;state=working:id=a\x1b\\\x1b]7501;state=done:id=aa\x1b\\\x1b]7501;state=working:id=a/b\x1b\\"
        );
        r.take(b"state=clear:id=a");
        assert_eq!(
            replay(&r),
            "\x1b]7501;state=idle\x1b\\\x1b]7501;state=done:id=aa\x1b\\"
        );
        r.take(b"state=clear");
        assert!(r.0.is_empty());
    }

    #[test]
    fn update_order_decides_which_of_256_records_is_evicted() {
        let mut r = StatusRecords::default();
        for n in 0..256 {
            r.take(format!("state=idle:id={n}").as_bytes());
        }
        r.take(b"state=idle:id=0");
        r.take(b"state=working:id=new");
        assert_eq!(r.0.len(), 256);
        assert!(r.0.iter().any(|entry| entry.id == b"0"));
        assert!(!r.0.iter().any(|entry| entry.id == b"1"));
    }

    #[test]
    fn only_valid_fields_reach_the_picture() {
        let mut r = StatusRecords::default();
        r.take(b"bad:state = idle :state=blocked:future=v:kind=question:app=one/two:progress=85:title=4pyT:msg=YQ");
        assert_eq!(
            replay(&r),
            "\x1b]7501;state=blocked:kind=question:progress=85:title=4pyT:msg=YQ\x1b\\"
        );
        r.take(b"state=idle:kind=auth:progress=1:app=cli");
        assert_eq!(replay(&r), "\x1b]7501;state=idle:app=cli\x1b\\");
        r.take(b"state=blocked:kind=other:progress=101");
        assert_eq!(replay(&r), "\x1b]7501;state=blocked\x1b\\");
    }

    #[test]
    fn every_pair_is_bounded_before_replacing_or_clearing() {
        let mut r = StatusRecords::default();
        // 2048 and 192 decoded bytes, with and without padding.
        let msg = "YWFh".repeat(682) + "YWE=";
        let title = "YWFh".repeat(64);
        r.take(format!("state=done:msg={msg}:title={title}").as_bytes());
        let before = replay(&r);
        assert!(before.contains(&msg) && before.contains(&title));
        for field in [
            "id=".to_owned(),
            "id=/x".into(),
            "id=a//b".into(),
            "id=x!".into(),
            "id=a/b/c/d/e/f/g/h/i".into(),
            format!("id={}", "x".repeat(33)),
            format!("id={}/z", vec!["x".repeat(31); 4].join("/")),
            format!("app={}", "x".repeat(33)),
            format!("{}=a", "x".repeat(17)),
            format!("msg={msg}a:msg=YQ"),
            format!("title={title}a"),
            format!("msg={}", "YWFh".repeat(683)), // 2732 encoded but 2049 decoded
            "title=/w==".into(),
            "msg=YQ=".into(),
            "msg=YR==".into(),
            "msg=YQ===".into(),
            "msg=YQ==YQ==".into(),
            "msg=AA".into(),
            "msg=fw".into(),
            "title=woA=".into(),
        ] {
            r.take(format!("state=clear:{field}").as_bytes());
            assert_eq!(replay(&r), before, "{field}");
        }
    }

    #[test]
    fn arbitrary_bytes_never_panic_or_manufacture_a_question() {
        let mut r = StatusRecords::default();
        let mut seed = 0xcafe_babe_d00d_f00du64;
        let mut random = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for _ in 0..4096 {
            let len = (random() % 4352) as usize;
            let bytes: Vec<u8> = (0..len).map(|_| random() as u8).collect();
            assert_eq!(r.take(&bytes), bytes == b"?");
            let report = [b"state=working:msg=".as_slice(), &bytes].concat();
            assert!(!r.take(&report));
            r.observe(&bytes);
            assert!(r.0.len() <= MAX_RECORDS);
        }
    }
}
