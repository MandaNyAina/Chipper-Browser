//! Proxy auto-config (PAC) script that makes Chromium's network service refuse blocked hosts,
//! including WebSocket traffic that request handlers never see.

/// Builds a PAC script from blocklist `patterns`.
///
/// Listed hosts (and their subdomains, via `dnsDomainIs(host, '.' + h)`) are sent to the dead
/// proxy `PROXY 127.0.0.1:9`; everything else is `DIRECT`. Rules:
/// - patterns containing `/` (host + path) are skipped: a PAC never sees paths;
/// - hosts are lowercased and deduplicated, input order is kept (output is deterministic);
/// - a host is emitted only if it is made of non-empty `[a-z0-9_-]` labels separated by dots, so
///   IPv6 literals, ports, leading/trailing dots, whitespace and non-ASCII names (callers should
///   pass punycode) are skipped rather than emitted broken. This also means no quote, backslash,
///   `<` or line break from an input can ever reach the script, so `</script>` and string
///   injection are impossible by construction;
/// - the request host is lowercased and stripped of trailing dots before matching, so the
///   fully-qualified `evil.com.` (and `EVIL.COM..`) cannot evade an `evil.com` entry (the
///   regex is written `[.]` so the script stays free of backslashes);
/// - with no usable host the script always returns `DIRECT`.
pub fn build_pac(patterns: &[String]) -> String {
    let mut hosts: Vec<String> = Vec::new();
    for p in patterns {
        let h = p.to_ascii_lowercase();
        if valid_host(&h) && !hosts.contains(&h) {
            hosts.push(h);
        }
    }
    if hosts.is_empty() {
        return "function FindProxyForURL(url, host) { return 'DIRECT'; }".to_string();
    }
    let list = hosts
        .iter()
        .map(|h| format!("\"{h}\""))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "function FindProxyForURL(url, host) {{ host = host.toLowerCase().replace(/[.]+$/, ''); var B = [{list}]; \
         for (var i = 0; i < B.length; i++) {{ if (host == B[i] || dnsDomainIs(host, '.' + B[i])) \
         return 'PROXY 127.0.0.1:9'; }} return 'DIRECT'; }}"
    )
}

fn valid_host(h: &str) -> bool {
    !h.is_empty()
        && h.split('.').all(|l| {
            !l.is_empty()
                && l.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        })
}
