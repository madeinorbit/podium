//! OSC 7501 through a real pty, with no client present at query time.
#![cfg(all(target_os = "linux", feature = "screen"))]

mod common;
use common::*;
use std::fs;
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(5);
const REPLY: &[u8] =
    b"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

fn query(enabled: bool) {
    let dir = Scratch::new("status");
    let sock = dir.path("s");
    // Turn off echo so even the kernel cannot reflect a reply. Two reads with a
    // short timeout capture both a missing answer and a duplicate answer.
    create(
        &sock,
        if enabled { &["--agent-status"] } else { &[] },
        &[
            "sh",
            "-ec",
            r#"
            stty raw -echo min 0 time 5
            printf '\033]75'
            sleep .05
            printf '01;?\033\\'
            dd bs=4096 count=2 > "$1/answer" 2>/dev/null
            printf '\033]7501;state=done\007'
            touch "$1/read"
        "#,
            "child",
            dir.0.to_str().unwrap(),
        ],
    );
    wait_until("child read before any attach", WAIT, || {
        dir.path("read").exists()
    });
    let (mut c, _) = Conn::open(&sock, READER, 0);
    let mut hosts = Hosts::default();
    hosts.track(&c);
    assert_eq!(
        fs::read(dir.path("answer")).unwrap(),
        if enabled { REPLY } else { b"" }
    );

    let mut ring = Vec::new();
    loop {
        let (ty, p) = c.next(WAIT).expect("ring and exit");
        match ty {
            H_DATA => ring.extend_from_slice(&p[8..]),
            H_EXITED => break,
            _ => panic!("unexpected frame {ty}"),
        }
    }
    assert_eq!(ring, b"\x1b]7501;?\x1b\\\x1b]7501;state=done\x07");
    c.send(&frame(0x0b, &[]));
    let (ty, p) = c.next(WAIT).expect("picture");
    assert_eq!(ty, 0x8d);
    assert!(p.ends_with(b"\x1b]7501;state=done\x1b\\"));
}

#[test]
fn detached_query_is_answered_once_and_the_reply_never_enters_the_ring() {
    query(true);
}

#[test]
fn without_the_flag_a_detached_query_is_silent_and_reports_still_replay() {
    query(false);
}

#[test]
fn exit_drops_only_working_and_blocked_after_the_final_read() {
    let dir = Scratch::new("status-exit");
    let sock = dir.path("s");
    create(
        &sock,
        &[],
        &[
            "sh",
            "-c",
            r#"printf '\033]7501;state=idle\007\033]7501;state=done:id=d\007\033]7501;state=error:id=e\007\033]7501;state=working:id=w\007\033]7501;state=blocked:id=b\007'"#,
        ],
    );
    let (mut c, _) = Conn::open(&sock, READER, u64::MAX);
    let mut hosts = Hosts::default();
    hosts.track(&c);
    while c.next(WAIT).expect("exit").0 != H_EXITED {}
    c.send(&frame(0x0b, &[]));
    let (ty, p) = c.next(WAIT).expect("picture");
    assert_eq!(ty, 0x8d);
    let picture = String::from_utf8_lossy(&p[13..]);
    assert!(picture.contains("state=idle"));
    assert!(picture.contains("state=done:id=d"));
    assert!(picture.contains("state=error:id=e"));
    assert!(!picture.contains("working") && !picture.contains("blocked"));
}
