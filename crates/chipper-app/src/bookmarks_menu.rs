//! The bookmarks menu: a native menu (`Window::show_menu`) under the toolbar's bookmarks
//! button. The toolbar is an 88 px view, so an HTML dropdown would be cut off at its
//! bottom edge; a native menu draws over the page, follows the system theme and comes with
//! keyboard navigation, Escape and VoiceOver.
//!
//! - one item per bookmark (its title): opens it in the current tab (`TabManager::navigate`,
//!   the same path as typed input, so listed and internal URLs stay refused);
//! - a "Remove Bookmark" submenu with the same entries;
//! - no bookmark: one disabled line saying how to add one.
//!
//! [`plan`] and [`action`] are pure (tested); [`show`] is the CEF glue.

use crate::bridge::BookmarkInfo;
use crate::window::{later, tabs_task};
use cef::*;

/// First command id of the "open" items; `OPEN + i` opens bookmark `i`.
pub const OPEN: i32 = 1000;
/// First command id of the "remove" items; `REMOVE + i` removes bookmark `i`.
pub const REMOVE: i32 = 4000;
/// Command id of the "remove" submenu itself.
pub const REMOVE_MENU: i32 = 900;
/// Command id of the empty-state line.
pub const EMPTY: i32 = 901;
/// Bookmarks listed in the menu (the ids of both ranges must not overlap).
pub const MAX_ITEMS: usize = 3000;
/// Longest label, in characters (longer titles end with an ellipsis).
pub const MAX_LABEL: usize = 60;

pub const EMPTY_LABEL: &str = "No bookmarks yet. Use the star to save this page.";
pub const REMOVE_LABEL: &str = "Remove Bookmark";

/// One line of the menu.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Line {
    Item {
        id: i32,
        label: String,
        enabled: bool,
    },
    Separator,
    Sub {
        id: i32,
        label: String,
        items: Vec<Line>,
    },
}

/// What a command does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Open(String),
    Remove(String),
}

/// The label shown for a bookmark: its title (else its URL), at most [`MAX_LABEL`]
/// characters, `&` doubled (macOS menus would otherwise read it as a mnemonic marker).
pub fn label(b: &BookmarkInfo) -> String {
    let text = if b.title.trim().is_empty() {
        b.url.trim()
    } else {
        b.title.trim()
    };
    let one_line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let mut out: String = one_line.chars().take(MAX_LABEL).collect();
    if one_line.chars().count() > MAX_LABEL {
        out.pop();
        out.push('\u{2026}');
    }
    out.replace('&', "&&")
}

/// The menu for `list`.
pub fn plan(list: &[BookmarkInfo]) -> Vec<Line> {
    if list.is_empty() {
        return vec![Line::Item {
            id: EMPTY,
            label: EMPTY_LABEL.to_string(),
            enabled: false,
        }];
    }
    let shown = &list[..list.len().min(MAX_ITEMS)];
    let item = |base: i32| {
        move |(i, b): (usize, &BookmarkInfo)| Line::Item {
            id: base + i as i32,
            label: label(b),
            enabled: true,
        }
    };
    let mut lines: Vec<Line> = shown.iter().enumerate().map(item(OPEN)).collect();
    lines.push(Line::Separator);
    lines.push(Line::Sub {
        id: REMOVE_MENU,
        label: REMOVE_LABEL.to_string(),
        items: shown.iter().enumerate().map(item(REMOVE)).collect(),
    });
    lines
}

/// The action of `command` for the `list` the menu was built from.
pub fn action(command: i32, list: &[BookmarkInfo]) -> Option<Action> {
    let pick = |base: i32| {
        let i = usize::try_from(command.checked_sub(base)?).ok()?;
        (i < MAX_ITEMS).then(|| list.get(i)).flatten()
    };
    if let Some(b) = pick(REMOVE) {
        Some(Action::Remove(b.url.clone()))
    } else {
        (command < REMOVE)
            .then(|| pick(OPEN))
            .flatten()
            .map(|b| Action::Open(b.url.clone()))
    }
}

wrap_menu_model_delegate! {
    struct BookmarksMenu { list: Vec<BookmarkInfo> }

    impl MenuModelDelegate {
        fn execute_command(&self, _menu_model: Option<&mut MenuModel>, command_id: i32, _event_flags: EventFlags) {
            let Some(a) = action(command_id, &self.list) else { return };
            tabs_task(move |t| match a {
                Action::Open(url) => {
                    if let Some(id) = t.active_id() {
                        t.navigate(id, &url);
                    } else {
                        t.new_tab(&url);
                    }
                }
                Action::Remove(url) => {
                    if let Err(e) = t.remove_bookmark(&url) {
                        t.notice(&e);
                    }
                }
            });
        }

        fn menu_closed(&self, _menu_model: Option<&mut MenuModel>) {
            tabs_task(|t| t.push_event(crate::bridge::MENU_CLOSED_EVENT));
        }
    }
}

fn fill(model: &MenuModel, lines: &[Line]) {
    for line in lines {
        match line {
            Line::Item { id, label, enabled } => {
                model.add_item(*id, Some(&CefString::from(label.as_str())));
                model.set_enabled(*id, *enabled as i32);
            }
            Line::Separator => {
                model.add_separator();
            }
            Line::Sub { id, label, items } => {
                if let Some(sub) = model.add_sub_menu(*id, Some(&CefString::from(label.as_str()))) {
                    fill(&sub, items);
                }
            }
        }
    }
}

/// Shows the menu with its top-left corner at `at` (screen DIP). Posted as its own task:
/// on macOS the menu runs a nested loop, which must not hold the shell borrowed.
pub fn show(window: &Window, list: Vec<BookmarkInfo>, at: Point) {
    let window = window.clone();
    later(0, move || {
        let mut delegate = BookmarksMenu::new(list.clone());
        let Some(mut model) = menu_model_create(Some(&mut delegate)) else {
            return;
        };
        fill(&model, &plan(&list));
        crate::selftest_hook!(on_bookmarks_menu(&plan(&list)));
        window.show_menu(Some(&mut model), Some(&at), MenuAnchorPosition::TOPLEFT);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(t: &str, u: &str) -> BookmarkInfo {
        BookmarkInfo {
            title: t.into(),
            url: u.into(),
        }
    }

    #[test]
    fn empty_menu_says_how_to_add() {
        assert_eq!(
            plan(&[]),
            vec![Line::Item {
                id: EMPTY,
                label: "No bookmarks yet. Use the star to save this page.".into(),
                enabled: false
            }]
        );
        assert_eq!(action(EMPTY, &[]), None);
    }

    #[test]
    fn items_then_remove_submenu() {
        let list = vec![
            b("Alpha", "https://a.example/"),
            b("", "https://b.example/x"),
        ];
        assert_eq!(
            plan(&list),
            vec![
                Line::Item {
                    id: 1000,
                    label: "Alpha".into(),
                    enabled: true
                },
                Line::Item {
                    id: 1001,
                    label: "https://b.example/x".into(),
                    enabled: true
                },
                Line::Separator,
                Line::Sub {
                    id: REMOVE_MENU,
                    label: "Remove Bookmark".into(),
                    items: vec![
                        Line::Item {
                            id: 4000,
                            label: "Alpha".into(),
                            enabled: true
                        },
                        Line::Item {
                            id: 4001,
                            label: "https://b.example/x".into(),
                            enabled: true
                        },
                    ]
                }
            ]
        );
        assert_eq!(
            action(1001, &list),
            Some(Action::Open("https://b.example/x".into()))
        );
        assert_eq!(
            action(4000, &list),
            Some(Action::Remove("https://a.example/".into()))
        );
        for none in [
            999,
            1002,
            3999,
            4002,
            REMOVE_MENU,
            EMPTY,
            -1,
            i32::MIN,
            i32::MAX,
        ] {
            assert_eq!(action(none, &list), None, "{none}");
        }
    }

    #[test]
    fn labels_are_one_line_short_and_escape_ampersands() {
        assert_eq!(
            label(&b("  Fish & Chips ", "https://f.example/")),
            "Fish && Chips"
        );
        assert_eq!(label(&b("a\nb\tc", "u")), "a b c");
        let long = "x".repeat(80);
        let l = label(&b(&long, "u"));
        assert_eq!(l.chars().count(), MAX_LABEL);
        assert!(l.ends_with('\u{2026}'));
        assert_eq!(label(&b(&"y".repeat(60), "u")), "y".repeat(60));
    }
}
