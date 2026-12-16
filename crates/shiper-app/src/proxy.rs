//! WebSocket blocking: CEF request handlers never see `ws:`/`wss:` (spike report,
//! section 3), so the user's listed hosts are also sent to a dead proxy by a PAC script
//! (`shiper_core::pac::build_pac`) set as the `proxy` preference of the global request
//! context. The network service applies it to every request (pages, sub-frames,
//! workers, WebSockets); a listed host is not even resolved.
//!
//! Applied in `on_context_initialized` (before the first load) and after every change
//! of the blocklist (`BlocklistService::on_change` listener, see `app.rs`).
//!
//! Known limits (to document in the README, Task 8):
//! - Chromium always bypasses the proxy for `localhost`, `*.localhost`, `127.0.0.1` and
//!   `[::1]`: WebSockets to those are not blocked (http(s) still is, by the handler);
//! - connections already open (an established WebSocket) are not cut when a host is
//!   added; only new connections are refused;
//! - patterns with a path (`host/path`) cannot be expressed in a PAC (it sees hosts
//!   only): they are enforced for http(s) by the request handler, not for ws/wss;
//! - while the PAC is set Chromium ignores the system proxy settings;
//! - the preference is persisted in the profile: it is re-applied at every start.

use cef::*;
use shiper_core::pac::build_pac;

/// Hosts to put in the PAC and the patterns left out (with the reason).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PacHosts {
    pub hosts: Vec<String>,
    /// `(pattern, reason)` for every pattern that cannot be in the PAC.
    pub skipped: Vec<(String, &'static str)>,
}

/// Selects the PAC hosts from blocklist patterns: host-only patterns, normalized through
/// `url::Host` (lowercase punycode), domains made of `[a-z0-9_-]` labels or IPv4
/// literals. Path patterns, IPv6 literals and anything unparsable are skipped.
pub fn pac_hosts(patterns: &[String]) -> PacHosts {
    let mut out = PacHosts::default();
    for p in patterns {
        let why = if p.contains('/') {
            Some(PATH_PATTERN)
        } else {
            match url::Host::parse(p) {
                Ok(url::Host::Domain(d)) if pac_safe(&d) => {
                    if !out.hosts.contains(&d) {
                        out.hosts.push(d);
                    }
                    None
                }
                Ok(url::Host::Ipv4(ip)) => {
                    let ip = ip.to_string();
                    if !out.hosts.contains(&ip) {
                        out.hosts.push(ip);
                    }
                    None
                }
                Ok(url::Host::Ipv6(_)) => Some(IPV6),
                _ => Some(INVALID),
            }
        };
        if let Some(why) = why {
            out.skipped.push((p.clone(), why));
        }
    }
    out
}

/// Same rule as `build_pac` (which silently drops anything else): non-empty
/// `[a-z0-9_-]` labels separated by dots.
fn pac_safe(host: &str) -> bool {
    !host.is_empty()
        && host.split('.').all(|l| {
            !l.is_empty()
                && l.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        })
}

/// Builds the PAC for `patterns` and sets it on the global request context (UI thread).
/// Returns false (and logs) if CEF refuses it.
pub fn apply(patterns: &[String]) -> bool {
    if currently_on(ThreadId::UI) != 1 {
        eprintln!("Shiper Browser: PAC: not on the UI thread; proxy rules not updated");
        return false;
    }
    let sel = pac_hosts(patterns);
    for (p, why) in &sel.skipped {
        if *why == PATH_PATTERN {
            // Expected: enforced by the request handler for http(s).
            if cfg!(debug_assertions) {
                println!("Shiper Browser: PAC: {p}: {why}");
            }
        } else {
            eprintln!("Shiper Browser: PAC: pattern {p:?} left out of the proxy rules: {why}");
        }
    }
    let script = build_pac(&sel.hosts);
    let encoded = CefString::from(&base64_encode(Some(script.as_bytes()))).to_string();
    let url = format!("data:application/x-ns-proxy-autoconfig;base64,{encoded}");
    let ok = set_proxy_pref(&url);
    crate::selftest_hook!(on_pac_applied(&sel.hosts, ok));
    ok
}

fn set_proxy_pref(pac_url: &str) -> bool {
    let Some(ctx) = request_context_get_global_context() else {
        eprintln!("Shiper Browser: PAC: no global request context");
        return false;
    };
    let name = CefString::from("proxy");
    if ctx.can_set_preference(Some(&name)) != 1 {
        eprintln!("Shiper Browser: PAC: the proxy preference cannot be set");
        return false;
    }
    let (Some(dict), Some(mut value)) = (dictionary_value_create(), value_create()) else {
        eprintln!("Shiper Browser: PAC: cannot allocate CEF values");
        return false;
    };
    dict.set_string(
        Some(&CefString::from("mode")),
        Some(&CefString::from("pac_script")),
    );
    dict.set_string(
        Some(&CefString::from("pac_url")),
        Some(&CefString::from(pac_url)),
    );
    value.set_dictionary(Some(&mut dict.clone()));
    // Trap of the cef crate: an error out-parameter built with CefString::default() is
    // passed as a NULL pointer and set_preference then fails silently. Use a non-empty
    // string.
    let mut err = CefString::from(" ");
    let ok = ctx.set_preference(Some(&name), Some(&mut value), Some(&mut err)) == 1;
    if !ok {
        eprintln!(
            "Shiper Browser: PAC: set_preference(proxy) failed: {}",
            err.to_string().trim()
        );
    }
    ok
}

pub const PATH_PATTERN: &str = "has a path (PAC sees hosts only; http(s) still blocked)";
pub const IPV6: &str = "IPv6 literal";
pub const INVALID: &str = "not a usable host name";

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn host_patterns_kept_in_order() {
        let r = pac_hosts(&s(&["ads.test.example", "b.example", "ads.test.example"]));
        assert_eq!(r.hosts, s(&["ads.test.example", "b.example"]));
        assert!(r.skipped.is_empty());
    }

    #[test]
    fn non_ascii_hosts_become_punycode() {
        let r = pac_hosts(&s(&["bücher.example", "XN--BCHER-KVA.EXAMPLE"]));
        assert_eq!(r.hosts, s(&["xn--bcher-kva.example"]));
    }

    #[test]
    fn path_ipv6_and_garbage_are_skipped() {
        let r = pac_hosts(&s(&[
            "a.example/ads",
            "[::1]",
            "a b.example",
            "x!y.example",
            "",
            "10.1.2.3",
            "under_score.example",
        ]));
        assert_eq!(r.hosts, s(&["10.1.2.3", "under_score.example"]));
        assert_eq!(
            r.skipped,
            vec![
                ("a.example/ads".to_string(), PATH_PATTERN),
                ("[::1]".to_string(), IPV6),
                ("a b.example".to_string(), INVALID),
                ("x!y.example".to_string(), INVALID),
                ("".to_string(), INVALID),
            ]
        );
    }

    #[test]
    fn script_contains_every_kept_host() {
        let r = pac_hosts(&s(&["ads.test.example", "bücher.example", "a.example/p"]));
        let pac = build_pac(&r.hosts);
        assert!(pac.contains("\"ads.test.example\""));
        assert!(pac.contains("\"xn--bcher-kva.example\""));
        assert!(!pac.contains("\"a.example"));
    }
}
