use chipper_core::fullscreen_notice::{Action, Notice, NOTICE_MS, NOTICE_TEXT};

#[test]
fn text_and_duration() {
    assert_eq!(NOTICE_TEXT, "Press Esc to exit full screen");
    assert_eq!(NOTICE_MS, 3000);
}

#[test]
fn enter_shows_and_schedules_the_timeout() {
    let mut n = Notice::new();
    assert!(!n.visible());
    let a = n.fullscreen(true);
    assert!(n.visible());
    assert_eq!(
        a,
        vec![
            Action::Show,
            Action::HideAfter {
                token: 1,
                ms: NOTICE_MS
            }
        ]
    );
}

#[test]
fn timeout_hides_once() {
    let mut n = Notice::new();
    n.fullscreen(true);
    assert_eq!(n.timeout(1), vec![Action::Hide]);
    assert!(!n.visible());
    assert_eq!(n.timeout(1), vec![], "a second timeout does nothing");
}

#[test]
fn exit_hides_at_once_and_the_pending_timeout_is_stale() {
    let mut n = Notice::new();
    n.fullscreen(true);
    assert_eq!(n.fullscreen(false), vec![Action::Hide]);
    assert!(!n.visible());
    assert_eq!(n.timeout(1), vec![]);
    // Leaving again (no overlay) does nothing.
    assert_eq!(n.fullscreen(false), vec![]);
}

#[test]
fn re_enter_shows_again_and_the_old_timeout_cannot_hide_the_new_notice() {
    let mut n = Notice::new();
    n.fullscreen(true); // token 1
    n.fullscreen(false);
    let a = n.fullscreen(true); // token 2
    assert_eq!(
        a,
        vec![
            Action::Show,
            Action::HideAfter {
                token: 2,
                ms: NOTICE_MS
            }
        ]
    );
    assert_eq!(n.timeout(1), vec![], "the first enter's timer is stale");
    assert!(n.visible());
    assert_eq!(n.timeout(2), vec![Action::Hide]);
}

#[test]
fn entering_twice_in_a_row_restarts_the_display_time() {
    // e.g. another tab's fullscreen right after a switch.
    let mut n = Notice::new();
    n.fullscreen(true);
    let a = n.fullscreen(true);
    assert_eq!(
        a,
        vec![
            Action::Show,
            Action::HideAfter {
                token: 2,
                ms: NOTICE_MS
            }
        ]
    );
    assert_eq!(n.timeout(1), vec![]);
    assert!(n.visible());
}

#[test]
fn a_window_going_away_always_clears_it() {
    let mut n = Notice::new();
    n.fullscreen(true);
    assert_eq!(n.clear(), vec![Action::Hide]);
    assert!(!n.visible());
    assert_eq!(n.clear(), vec![]);
}
