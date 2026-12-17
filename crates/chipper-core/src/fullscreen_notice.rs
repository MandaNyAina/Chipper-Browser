//! Timing and state of the "Press Esc to exit full screen" notice shown by the browser
//! when a page goes fullscreen inside the window (the toolbar is hidden then, and a page
//! could otherwise draw a fake browser chrome). Pure: the shell turns [`Action`]s into
//! CEF Views calls and a delayed task.
//!
//! The notice is shown when a page enters HTML fullscreen, removed after [`NOTICE_MS`] or
//! as soon as it leaves; entering again shows it again. Every show carries a token: a
//! timeout of an earlier show (or of a notice already removed) is ignored.

/// The notice's text.
pub const NOTICE_TEXT: &str = "Press Esc to exit full screen";
/// How long it stays up.
pub const NOTICE_MS: i64 = 3000;

/// What the shell must do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// Show the overlay (replacing one that is already up).
    Show,
    /// Call [`Notice::timeout`] with `token` after `ms` milliseconds.
    HideAfter { token: u64, ms: i64 },
    /// Remove the overlay.
    Hide,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Notice {
    visible: bool,
    token: u64,
}

impl Notice {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn visible(&self) -> bool {
        self.visible
    }

    /// A page entered (`true`) or left (`false`) fullscreen in the window.
    pub fn fullscreen(&mut self, on: bool) -> Vec<Action> {
        if on {
            self.token += 1;
            self.visible = true;
            vec![
                Action::Show,
                Action::HideAfter {
                    token: self.token,
                    ms: NOTICE_MS,
                },
            ]
        } else {
            self.clear()
        }
    }

    /// The delayed task of show `token` fired.
    pub fn timeout(&mut self, token: u64) -> Vec<Action> {
        if self.visible && token == self.token {
            self.visible = false;
            vec![Action::Hide]
        } else {
            vec![]
        }
    }

    /// Removes the notice whatever happens next (fullscreen over, window going away).
    pub fn clear(&mut self) -> Vec<Action> {
        if std::mem::replace(&mut self.visible, false) {
            vec![Action::Hide]
        } else {
            vec![]
        }
    }
}
