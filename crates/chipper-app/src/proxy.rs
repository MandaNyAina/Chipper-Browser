//! WebSocket blocking: CEF request handlers never see `ws:`/`wss:` (spike report,
//! section 3), so the user's listed hosts are also sent to a dead proxy by a PAC script
//! (`chipper_core::pac::build_pac`) set as the `proxy` preference of the global request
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
use chipper_core::pac::build_pac;
use std::cell::RefCell;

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

thread_local! {
    /// The request context of every tab (UI thread only), see [`tab_context`].
    static TAB_CONTEXT: RefCell<Option<RequestContext>> = const { RefCell::new(None) };
}

/// The request context used by every tab BrowserView (never by the toolbar): it shares
/// storage and preferences with the global context and carries
/// `handlers::request::TabContextHandler`, which blocks requests that have no browser
/// (service workers, shared workers) and therefore never reach the tab's
/// `RequestHandler`. Created on first use (UI thread, after `on_context_initialized`).
pub fn tab_context() -> Option<RequestContext> {
    TAB_CONTEXT.with(|c| {
        if c.borrow().is_none() {
            let mut global = request_context_get_global_context();
            let mut handler = crate::handlers::request::tab_context_handler();
            let ctx =
                request_context_cef_create_context_shared(global.as_mut(), Some(&mut handler));
            if ctx.is_none() {
                eprintln!("Chipper Browser: cannot create the tab request context");
            }
            *c.borrow_mut() = ctx;
        }
        c.borrow().clone()
    })
}

/// Every context whose preferences must carry the PAC and the privacy settings.
fn contexts() -> Vec<RequestContext> {
    let mut v: Vec<RequestContext> = request_context_get_global_context().into_iter().collect();
    if let Some(t) = TAB_CONTEXT.with(|c| c.borrow().clone()) {
        v.push(t);
    }
    v
}

/// The `data:` URL of the PAC for `patterns` (logs the patterns left out).
fn pac_url(patterns: &[String]) -> (String, Vec<String>) {
    let sel = pac_hosts(patterns);
    for (p, why) in &sel.skipped {
        if *why == PATH_PATTERN {
            // Expected: enforced by the request handler for http(s).
            if cfg!(debug_assertions) {
                println!("Chipper Browser: PAC: {p}: {why}");
            }
        } else {
            eprintln!("Chipper Browser: PAC: pattern {p:?} left out of the proxy rules: {why}");
        }
    }
    let script = build_pac(&sel.hosts);
    let encoded = CefString::from(&base64_encode(Some(script.as_bytes()))).to_string();
    (
        format!("data:application/x-ns-proxy-autoconfig;base64,{encoded}"),
        sel.hosts,
    )
}

/// Builds the PAC for `patterns` and sets it on the global context and the tab context
/// (UI thread). Returns false (and logs) if CEF refuses it anywhere.
pub fn apply(patterns: &[String]) -> bool {
    if currently_on(ThreadId::UI) != 1 {
        eprintln!("Chipper Browser: PAC: not on the UI thread; proxy rules not updated");
        return false;
    }
    let (url, _hosts) = pac_url(patterns);
    let mut ok = true;
    for ctx in contexts() {
        ok &= set_proxy_pref(&ctx, &url);
    }
    crate::selftest_hook!(on_pac_applied(&_hosts, ok));
    ok
}

/// PAC plus privacy preferences on one context (used when the tab context finishes its
/// initialization, before its first request).
pub fn apply_to(ctx: &RequestContext, patterns: &[String]) -> bool {
    let (url, _hosts) = pac_url(patterns);
    let ok = set_proxy_pref(ctx, &url);
    crate::selftest_hook!(on_pac_applied(&_hosts, ok));
    set_privacy_prefs(ctx) && ok
}

/// "Only the ad-list refresh leaves the network": `net.network_prediction_options = 2`
/// (never preconnect, prefetch or predict DNS), set on the global context at startup and
/// on the tab context.
///
/// WebRTC: the `webrtc.ip_handling_policy` preference is not registered by the Alloy
/// runtime in CEF 158 (`can_set_preference` refuses it; measured), so the policy is set
/// with the `webrtc-ip-handling-policy=disable_non_proxied_udp` switch instead (see
/// `app::network_switches`).
pub fn set_privacy_prefs(ctx: &RequestContext) -> bool {
    let Some(mut predict) = value_create() else {
        return false;
    };
    predict.set_int(2);
    let ok = set_pref(ctx, "net.network_prediction_options", &mut predict);
    crate::selftest_hook!(on_pref("network_prediction_options=2", ok));
    ok
}

/// Privacy preferences on the global context (UI thread, `on_context_initialized`).
pub fn apply_privacy_prefs_global() -> bool {
    request_context_get_global_context().is_some_and(|c| set_privacy_prefs(&c))
}

fn set_pref(ctx: &RequestContext, name: &str, value: &mut Value) -> bool {
    let n = CefString::from(name);
    if ctx.can_set_preference(Some(&n)) != 1 {
        eprintln!("Chipper Browser: preference {name} cannot be set");
        return false;
    }
    // Trap of the cef crate: an error out-parameter built with CefString::default() is
    // passed as a NULL pointer and set_preference then fails silently. Use a non-empty
    // string.
    let mut err = CefString::from(" ");
    let ok = ctx.set_preference(Some(&n), Some(value), Some(&mut err)) == 1;
    if !ok {
        eprintln!(
            "Chipper Browser: set_preference({name}) failed: {}",
            err.to_string().trim()
        );
    }
    ok
}

fn set_proxy_pref(ctx: &RequestContext, pac_url: &str) -> bool {
    let (Some(dict), Some(mut value)) = (dictionary_value_create(), value_create()) else {
        eprintln!("Chipper Browser: PAC: cannot allocate CEF values");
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
    // If the PAC cannot be evaluated, fail the request instead of going DIRECT.
    dict.set_bool(Some(&CefString::from("pac_mandatory")), 1);
    value.set_dictionary(Some(&mut dict.clone()));
    set_pref(ctx, "proxy", &mut value)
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
