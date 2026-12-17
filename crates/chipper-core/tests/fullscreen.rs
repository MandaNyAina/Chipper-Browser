use chipper_core::fullscreen::{reduce, Effect, Event, State};

fn st(html: Option<u32>, user: bool, os: bool, active: Option<u32>) -> State {
    State {
        html_fullscreen_tab: html,
        user_os_fullscreen: user,
        os_fullscreen: os,
        active_tab: active,
    }
}

#[test]
fn default_state_is_idle() {
    assert_eq!(State::default(), st(None, false, false, None));
}

#[test]
fn tab_activated_sets_active_tab() {
    assert_eq!(
        reduce(State::default(), Event::TabActivated(1)),
        (st(None, false, false, Some(1)), vec![])
    );
}

#[test]
fn html_enter_lays_out_in_window_without_os_fullscreen() {
    let s = st(None, false, false, Some(1));
    assert_eq!(
        reduce(s, Event::HtmlEnter(1)),
        (
            st(Some(1), false, false, Some(1)),
            vec![Effect::LayoutInWindow(true)]
        )
    );
}

#[test]
fn html_enter_from_non_active_tab_is_ignored() {
    let s = st(None, false, false, Some(1));
    // State untouched; the hidden page is asked to leave fullscreen.
    assert_eq!(
        reduce(s.clone(), Event::HtmlEnter(2)),
        (s, vec![Effect::ExitHtmlFullscreen(2)])
    );
    let none = State::default();
    assert_eq!(
        reduce(none.clone(), Event::HtmlEnter(2)),
        (none, vec![Effect::ExitHtmlFullscreen(2)])
    );
}

#[test]
fn html_enter_twice_is_idempotent() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(reduce(s.clone(), Event::HtmlEnter(1)), (s, vec![]));
}

#[test]
fn html_leave_restores_layout() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(
        reduce(s, Event::HtmlLeave(1)),
        (
            st(None, false, false, Some(1)),
            vec![Effect::LayoutInWindow(false)]
        )
    );
}

#[test]
fn html_leave_during_f11_keeps_os_fullscreen() {
    let s = st(Some(1), true, true, Some(1));
    let (next, fx) = reduce(s, Event::HtmlLeave(1));
    assert_eq!(next, st(None, true, true, Some(1)));
    assert_eq!(fx, vec![Effect::LayoutInWindow(false)]);
    assert!(!fx.contains(&Effect::SetOsFullscreen(false)));
}

#[test]
fn html_leave_from_other_tab_is_ignored() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(reduce(s.clone(), Event::HtmlLeave(2)), (s, vec![]));
    let idle = st(None, false, false, Some(1));
    assert_eq!(reduce(idle.clone(), Event::HtmlLeave(1)), (idle, vec![]));
}

#[test]
fn activating_another_tab_during_video_exits_layout() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(
        reduce(s, Event::TabActivated(2)),
        (
            st(None, false, false, Some(2)),
            vec![Effect::ExitHtmlFullscreen(1), Effect::LayoutInWindow(false)]
        )
    );
}

#[test]
fn reactivating_the_fullscreen_tab_changes_nothing() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(reduce(s.clone(), Event::TabActivated(1)), (s, vec![]));
}

#[test]
fn closing_the_fullscreen_tab_clears_state() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(
        reduce(s, Event::TabClosed(1)),
        (
            st(None, false, false, None),
            vec![Effect::LayoutInWindow(false)]
        )
    );
}

#[test]
fn closing_another_tab_does_nothing_to_fullscreen() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(reduce(s.clone(), Event::TabClosed(2)), (s, vec![]));
}

#[test]
fn closing_the_active_non_fullscreen_tab_forgets_it() {
    let s = st(None, false, false, Some(3));
    assert_eq!(
        reduce(s, Event::TabClosed(3)),
        (st(None, false, false, None), vec![])
    );
}

#[test]
fn crash_of_fullscreen_tab_exits_layout_but_keeps_it_active() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(
        reduce(s, Event::TabCrashed(1)),
        (
            st(None, false, false, Some(1)),
            vec![Effect::LayoutInWindow(false)]
        )
    );
}

#[test]
fn crash_of_other_tab_is_ignored() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(reduce(s.clone(), Event::TabCrashed(2)), (s, vec![]));
}

#[test]
fn user_os_toggle_enters_then_leaves() {
    let (s1, fx1) = reduce(State::default(), Event::UserOsToggle);
    assert_eq!(s1, st(None, true, false, None));
    assert_eq!(fx1, vec![Effect::SetOsFullscreen(true)]);
    let (s2, fx2) = reduce(s1, Event::UserOsToggle);
    assert_eq!(s2, st(None, false, false, None));
    assert_eq!(fx2, vec![Effect::SetOsFullscreen(false)]);
}

#[test]
fn os_entered_by_user_request_is_kept_even_during_html_fullscreen() {
    let (s, _) = reduce(st(Some(1), false, false, Some(1)), Event::UserOsToggle);
    assert_eq!(
        reduce(s, Event::OsFullscreenChanged(true)),
        (st(Some(1), true, true, Some(1)), vec![])
    );
}

#[test]
fn os_entered_by_html_fullscreen_without_user_request_is_reverted() {
    let s = st(Some(1), false, false, Some(1));
    assert_eq!(
        reduce(s, Event::OsFullscreenChanged(true)),
        (
            st(Some(1), false, true, Some(1)),
            vec![Effect::RevertOsFullscreen]
        )
    );
}

#[test]
fn os_entered_with_no_html_fullscreen_counts_as_user_request() {
    // Green button / menu role: nothing asked through UserOsToggle.
    let s = st(None, false, false, Some(1));
    assert_eq!(
        reduce(s, Event::OsFullscreenChanged(true)),
        (st(None, true, true, Some(1)), vec![])
    );
}

#[test]
fn os_left_clears_user_request() {
    let s = st(None, true, true, Some(1));
    assert_eq!(
        reduce(s, Event::OsFullscreenChanged(false)),
        (st(None, false, false, Some(1)), vec![])
    );
}

#[test]
fn revert_round_trip_ends_idle_in_window() {
    let s = st(None, false, false, Some(1));
    let (s, fx) = reduce(s, Event::HtmlEnter(1));
    assert_eq!(fx, vec![Effect::LayoutInWindow(true)]);
    let (s, fx) = reduce(s, Event::OsFullscreenChanged(true));
    assert_eq!(fx, vec![Effect::RevertOsFullscreen]);
    let (s, fx) = reduce(s, Event::OsFullscreenChanged(false));
    assert_eq!(fx, vec![]);
    assert_eq!(s, st(Some(1), false, false, Some(1)));
    let (s, fx) = reduce(s, Event::HtmlLeave(1));
    assert_eq!(fx, vec![Effect::LayoutInWindow(false)]);
    assert_eq!(s, st(None, false, false, Some(1)));
}

#[test]
fn activate_away_and_back_leaves_no_stale_state() {
    let s = st(Some(1), false, false, Some(1));
    let (s, fx) = reduce(s, Event::TabActivated(2));
    assert_eq!(
        fx,
        vec![Effect::ExitHtmlFullscreen(1), Effect::LayoutInWindow(false)]
    );
    let (s, fx) = reduce(s, Event::TabActivated(1));
    assert_eq!(fx, vec![]);
    assert_eq!(s, st(None, false, false, Some(1)));
    // The page can enter fullscreen again and gets the in-window layout.
    let (s, fx) = reduce(s, Event::HtmlEnter(1));
    assert_eq!(fx, vec![Effect::LayoutInWindow(true)]);
    assert_eq!(s, st(Some(1), false, false, Some(1)));
}

#[test]
fn closing_or_crashing_never_asks_the_page_to_exit() {
    let s = st(Some(1), false, false, Some(1));
    for e in [Event::TabClosed(1), Event::TabCrashed(1)] {
        let (_, fx) = reduce(s.clone(), e);
        assert_eq!(fx, vec![Effect::LayoutInWindow(false)]);
    }
}

#[test]
fn sequence_f11_around_a_video() {
    let s = st(None, false, false, Some(1));
    let (s, fx) = reduce(s, Event::HtmlEnter(1));
    assert_eq!(
        (&s, fx),
        (
            &st(Some(1), false, false, Some(1)),
            vec![Effect::LayoutInWindow(true)]
        )
    );
    let (s, fx) = reduce(s, Event::UserOsToggle);
    assert_eq!(
        (&s, fx),
        (
            &st(Some(1), true, false, Some(1)),
            vec![Effect::SetOsFullscreen(true)]
        )
    );
    let (s, fx) = reduce(s, Event::OsFullscreenChanged(true));
    assert_eq!((&s, fx), (&st(Some(1), true, true, Some(1)), vec![]));
    let (s, fx) = reduce(s, Event::HtmlLeave(1));
    assert_eq!(
        (&s, fx),
        (
            &st(None, true, true, Some(1)),
            vec![Effect::LayoutInWindow(false)]
        )
    );
    let (s, fx) = reduce(s, Event::UserOsToggle);
    assert_eq!(
        (&s, fx),
        (
            &st(None, false, true, Some(1)),
            vec![Effect::SetOsFullscreen(false)]
        )
    );
    let (s, fx) = reduce(s, Event::OsFullscreenChanged(false));
    assert_eq!((&s, fx), (&st(None, false, false, Some(1)), vec![]));
}

#[test]
fn sequence_user_leaves_f11_during_video() {
    let s = st(None, false, false, Some(1));
    let (s, fx) = reduce(s, Event::UserOsToggle);
    assert_eq!(
        (&s, fx),
        (
            &st(None, true, false, Some(1)),
            vec![Effect::SetOsFullscreen(true)]
        )
    );
    let (s, fx) = reduce(s, Event::OsFullscreenChanged(true));
    assert_eq!((&s, fx), (&st(None, true, true, Some(1)), vec![]));
    let (s, fx) = reduce(s, Event::HtmlEnter(1));
    assert_eq!(
        (&s, fx),
        (
            &st(Some(1), true, true, Some(1)),
            vec![Effect::LayoutInWindow(true)]
        )
    );
    let (s, fx) = reduce(s, Event::OsFullscreenChanged(false));
    assert_eq!((&s, fx), (&st(Some(1), false, false, Some(1)), vec![]));
    let (s, fx) = reduce(s, Event::HtmlLeave(1));
    assert_eq!(
        (&s, fx),
        (
            &st(None, false, false, Some(1)),
            vec![Effect::LayoutInWindow(false)]
        )
    );
}
