//! Pure tab bookkeeping (ids, order, active tab, display state), generic over the view
//! handle so it is tested without CEF. `tabs::TabManager` wraps it with CEF views.

use crate::bridge::{TabId, TabInfo};

/// Notice shown when a tab cannot be created safely (no per-tab request context).
pub const TAB_UNSAFE_NOTICE: &str = "Could not open the tab safely.";

/// Fail closed: a tab without the per-tab request context would silently fall back to the
/// shared global context, where service / shared workers would lose the blocklist checks.
/// Returns the notice to show instead of creating the tab, or `None` to go ahead.
pub fn refuse_tab_without_context(context_available: bool) -> Option<&'static str> {
    (!context_available).then_some(TAB_UNSAFE_NOTICE)
}

/// One tab and what the UI shows for it.
#[derive(Debug, Clone)]
pub struct Entry<V> {
    pub id: TabId,
    pub view: V,
    pub title: String,
    pub url: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

/// Ordered tabs with at most one active tab. Ids start at 1 and are never reused.
#[derive(Debug)]
pub struct TabList<V> {
    tabs: Vec<Entry<V>>,
    active: Option<TabId>,
    next_id: TabId,
}

impl<V> Default for TabList<V> {
    fn default() -> Self {
        Self {
            tabs: Vec::new(),
            active: None,
            next_id: 1,
        }
    }
}

impl<V> TabList<V> {
    pub fn new() -> Self {
        Self::default()
    }

    /// Appends a tab (not activated) and returns its new id.
    pub fn add(&mut self, view: V, url: &str) -> TabId {
        let id = self.next_id;
        // u32 ids: 4 billion tabs per run before saturating.
        self.next_id = self.next_id.saturating_add(1);
        self.tabs.push(Entry {
            id,
            view,
            title: String::new(),
            url: url.to_string(),
            loading: true,
            can_go_back: false,
            can_go_forward: false,
        });
        id
    }

    /// Makes `id` the active tab. Returns false if there is no such tab.
    pub fn activate(&mut self, id: TabId) -> bool {
        if self.get(id).is_some() {
            self.active = Some(id);
            true
        } else {
            false
        }
    }

    /// Removes a tab. If it was active, the tab now at its position (else the one
    /// before it) becomes active. Returns the removed entry.
    pub fn remove(&mut self, id: TabId) -> Option<Entry<V>> {
        let idx = self.tabs.iter().position(|t| t.id == id)?;
        let removed = self.tabs.remove(idx);
        if self.active == Some(id) {
            self.active = self
                .tabs
                .get(idx)
                .or_else(|| idx.checked_sub(1).and_then(|i| self.tabs.get(i)))
                .map(|t| t.id);
        }
        Some(removed)
    }

    pub fn active_id(&self) -> Option<TabId> {
        self.active
    }

    pub fn active(&self) -> Option<&Entry<V>> {
        self.active.and_then(|id| self.get(id))
    }

    pub fn get(&self, id: TabId) -> Option<&Entry<V>> {
        self.tabs.iter().find(|t| t.id == id)
    }

    pub fn get_mut(&mut self, id: TabId) -> Option<&mut Entry<V>> {
        self.tabs.iter_mut().find(|t| t.id == id)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Entry<V>> {
        self.tabs.iter()
    }

    pub fn find_id(&self, pred: impl Fn(&Entry<V>) -> bool) -> Option<TabId> {
        self.tabs.iter().find(|t| pred(t)).map(|t| t.id)
    }

    pub fn len(&self) -> usize {
        self.tabs.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tabs.is_empty()
    }

    /// What the UI shows (`tabs.changed` payload).
    pub fn snapshot(&self) -> Vec<TabInfo> {
        self.tabs
            .iter()
            .map(|t| TabInfo {
                id: t.id,
                title: t.title.clone(),
                url: t.url.clone(),
                active: self.active == Some(t.id),
                loading: t.loading,
                can_go_back: t.can_go_back,
                can_go_forward: t.can_go_forward,
                bookmarked: false,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tab_is_refused_without_its_request_context() {
        assert_eq!(
            refuse_tab_without_context(false),
            Some("Could not open the tab safely.")
        );
        assert_eq!(refuse_tab_without_context(true), None);
    }

    #[test]
    fn ids_are_monotonic_and_never_reused() {
        let mut l = TabList::new();
        let a = l.add((), "about:blank");
        let b = l.add((), "about:blank");
        assert_eq!((a, b), (1, 2));
        l.remove(b);
        assert_eq!(l.add((), "about:blank"), 3);
    }

    #[test]
    fn closing_active_tab_activates_neighbour() {
        let mut l = TabList::new();
        let ids: Vec<_> = (0..3).map(|_| l.add((), "u")).collect();
        l.activate(ids[1]);
        l.remove(ids[1]);
        assert_eq!(
            l.active_id(),
            Some(ids[2]),
            "the tab to the right takes its place"
        );
        l.remove(ids[2]);
        assert_eq!(l.active_id(), Some(ids[0]), "else the one to the left");
        l.remove(ids[0]);
        assert_eq!(l.active_id(), None);
        assert!(l.is_empty());
    }

    #[test]
    fn closing_inactive_tab_keeps_active() {
        let mut l = TabList::new();
        let a = l.add((), "u");
        let b = l.add((), "u");
        l.activate(a);
        assert!(l.remove(b).is_some());
        assert_eq!(l.active_id(), Some(a));
        assert!(l.remove(b).is_none(), "double close is a no-op");
    }

    #[test]
    fn activate_unknown_is_rejected() {
        let mut l: TabList<()> = TabList::new();
        assert!(!l.activate(9));
        assert_eq!(l.active_id(), None);
    }

    #[test]
    fn snapshot_reflects_state() {
        let mut l = TabList::new();
        let a = l.add((), "https://a.com/");
        let b = l.add((), "https://b.com/");
        l.activate(b);
        let e = l.get_mut(a).unwrap();
        e.title = "A".into();
        e.loading = false;
        e.can_go_back = true;
        let s = l.snapshot();
        assert_eq!(s.len(), 2);
        assert_eq!(
            (s[0].id, s[0].active, s[0].loading, s[0].can_go_back),
            (a, false, false, true)
        );
        assert_eq!(s[0].title, "A");
        assert_eq!(
            (s[1].id, s[1].active, s[1].url.as_str()),
            (b, true, "https://b.com/")
        );
    }
}
