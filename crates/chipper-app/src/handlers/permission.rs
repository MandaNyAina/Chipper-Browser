//! Permissions: deny by default (both the toolbar and the tabs).
//!
//! - `OnShowPermissionPrompt` hands a `u32` bitmask of `cef_permission_request_types_t`
//!   flags. Each set bit is decoded to a [`PermissionKind`]; the prompt is accepted only
//!   if every requested kind is allowed by `chipper_core::permissions::is_allowed` (under
//!   the policy name given by [`PermissionKind::policy_name`]). Today that is only
//!   pointer lock. Unknown bits, `CLIPBOARD` (a read/write prompt, NOT the sanitized
//!   write that needs no prompt), camera/mic, geolocation and notifications are denied.
//! - `OnRequestMediaAccessPermission` (camera / microphone / screen capture) is always
//!   cancelled.
//! - There is no fullscreen permission type: fullscreen arrives through
//!   `DisplayHandler::on_fullscreen_mode_change` (Task 6).

use crate::client::Kind;
use cef::*;
use chipper_core::permissions::is_allowed;

/// One `cef_permission_request_types_t` flag (CEF 158), or a bit CEF added later.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionKind {
    ArSession,
    CameraPanTiltZoom,
    CameraStream,
    CapturedSurfaceControl,
    Clipboard,
    TopLevelStorageAccess,
    DiskQuota,
    LocalFonts,
    Geolocation,
    HandTracking,
    IdentityProvider,
    IdleDetection,
    MicStream,
    MidiSysex,
    MultipleDownloads,
    Notifications,
    KeyboardLock,
    PointerLock,
    ProtectedMediaIdentifier,
    RegisterProtocolHandler,
    StorageAccess,
    VrSession,
    WebAppInstallation,
    WindowManagement,
    FileSystemAccess,
    LocalNetworkAccessDeprecated,
    LocalNetwork,
    LoopbackNetwork,
    Sensors,
    AmbientLogin,
    /// A bit this build does not know (always denied).
    Unknown(u32),
}

/// `(bit, kind, policy name)`, values of `cef_permission_request_types_t` in CEF 158
/// (checked against the `cef` crate constants in the tests).
const TABLE: [(u32, PermissionKind, &str); 30] = [
    (1, PermissionKind::ArSession, "ar-session"),
    (
        1 << 1,
        PermissionKind::CameraPanTiltZoom,
        "camera-pan-tilt-zoom",
    ),
    (1 << 2, PermissionKind::CameraStream, "camera"),
    (
        1 << 3,
        PermissionKind::CapturedSurfaceControl,
        "captured-surface-control",
    ),
    (1 << 4, PermissionKind::Clipboard, "clipboard-read-write"),
    (
        1 << 5,
        PermissionKind::TopLevelStorageAccess,
        "top-level-storage-access",
    ),
    (1 << 6, PermissionKind::DiskQuota, "disk-quota"),
    (1 << 7, PermissionKind::LocalFonts, "local-fonts"),
    (1 << 8, PermissionKind::Geolocation, "geolocation"),
    (1 << 9, PermissionKind::HandTracking, "hand-tracking"),
    (
        1 << 10,
        PermissionKind::IdentityProvider,
        "identity-provider",
    ),
    (1 << 11, PermissionKind::IdleDetection, "idle-detection"),
    (1 << 12, PermissionKind::MicStream, "microphone"),
    (1 << 13, PermissionKind::MidiSysex, "midi-sysex"),
    (
        1 << 14,
        PermissionKind::MultipleDownloads,
        "multiple-downloads",
    ),
    (1 << 15, PermissionKind::Notifications, "notifications"),
    (1 << 16, PermissionKind::KeyboardLock, "keyboard-lock"),
    (1 << 17, PermissionKind::PointerLock, "pointer-lock"),
    (
        1 << 18,
        PermissionKind::ProtectedMediaIdentifier,
        "protected-media-identifier",
    ),
    (
        1 << 19,
        PermissionKind::RegisterProtocolHandler,
        "register-protocol-handler",
    ),
    (1 << 20, PermissionKind::StorageAccess, "storage-access"),
    (1 << 21, PermissionKind::VrSession, "vr-session"),
    (
        1 << 22,
        PermissionKind::WebAppInstallation,
        "web-app-installation",
    ),
    (
        1 << 23,
        PermissionKind::WindowManagement,
        "window-management",
    ),
    (
        1 << 24,
        PermissionKind::FileSystemAccess,
        "file-system-access",
    ),
    (
        1 << 25,
        PermissionKind::LocalNetworkAccessDeprecated,
        "local-network-access",
    ),
    (1 << 26, PermissionKind::LocalNetwork, "local-network"),
    (1 << 27, PermissionKind::LoopbackNetwork, "loopback-network"),
    (1 << 28, PermissionKind::Sensors, "sensors"),
    (1 << 29, PermissionKind::AmbientLogin, "ambient-login"),
];

impl PermissionKind {
    /// The kind of a single bit.
    pub fn from_bit(bit: u32) -> Self {
        TABLE
            .iter()
            .find(|(b, _, _)| *b == bit)
            .map(|(_, k, _)| *k)
            .unwrap_or(PermissionKind::Unknown(bit))
    }

    /// The name checked against `chipper_core::permissions::is_allowed`; `None` for
    /// unknown bits.
    pub fn policy_name(self) -> Option<&'static str> {
        TABLE
            .iter()
            .find(|(_, k, _)| *k == self)
            .map(|(_, _, n)| *n)
    }
}

/// Every set bit of `mask`, lowest first.
pub fn decode(mask: u32) -> Vec<PermissionKind> {
    (0..32)
        .map(|i| 1u32 << i)
        .filter(|bit| mask & bit != 0)
        .map(PermissionKind::from_bit)
        .collect()
}

/// Whether a prompt for `mask` is accepted: a non-empty mask whose every kind is allowed.
pub fn prompt_allowed(mask: u32) -> bool {
    mask != 0
        && decode(mask)
            .into_iter()
            .all(|k| k.policy_name().is_some_and(is_allowed))
}

wrap_permission_handler! {
    pub struct ShellPermission { kind: Kind }

    impl PermissionHandler {
        fn on_request_media_access_permission(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut MediaAccessCallback>,
        ) -> i32 {
            // Camera, microphone, screen capture: never.
            if let Some(cb) = callback {
                cb.cancel();
            }
            let _origin = requesting_origin.map(|s| s.to_string()).unwrap_or_default();
            crate::selftest_hook!(on_permission("media", self.kind, &_origin, requested_permissions, false));
            1
        }

        fn on_show_permission_prompt(
            &self,
            _browser: Option<&mut Browser>,
            _prompt_id: u64,
            requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut PermissionPromptCallback>,
        ) -> i32 {
            // The toolbar is our own UI: it never needs a permission.
            let allow = self.kind == Kind::Tab && prompt_allowed(requested_permissions);
            if let Some(cb) = callback {
                cb.cont(if allow {
                    PermissionRequestResult::ACCEPT
                } else {
                    PermissionRequestResult::DENY
                });
            }
            let _origin = requesting_origin.map(|s| s.to_string()).unwrap_or_default();
            crate::selftest_hook!(on_permission("prompt", self.kind, &_origin, requested_permissions, allow));
            1
        }
    }
}

/// Permission handler for a view of `kind`.
pub fn handler(kind: Kind) -> PermissionHandler {
    ShellPermission::new(kind)
}

#[cfg(test)]
mod tests {
    use super::*;
    use PermissionKind as K;

    #[test]
    fn table_matches_cef_constants() {
        let cef = [
            (PermissionRequestTypes::AR_SESSION, K::ArSession),
            (
                PermissionRequestTypes::CAMERA_PAN_TILT_ZOOM,
                K::CameraPanTiltZoom,
            ),
            (PermissionRequestTypes::CAMERA_STREAM, K::CameraStream),
            (
                PermissionRequestTypes::CAPTURED_SURFACE_CONTROL,
                K::CapturedSurfaceControl,
            ),
            (PermissionRequestTypes::CLIPBOARD, K::Clipboard),
            (
                PermissionRequestTypes::TOP_LEVEL_STORAGE_ACCESS,
                K::TopLevelStorageAccess,
            ),
            (PermissionRequestTypes::DISK_QUOTA, K::DiskQuota),
            (PermissionRequestTypes::LOCAL_FONTS, K::LocalFonts),
            (PermissionRequestTypes::GEOLOCATION, K::Geolocation),
            (PermissionRequestTypes::HAND_TRACKING, K::HandTracking),
            (
                PermissionRequestTypes::IDENTITY_PROVIDER,
                K::IdentityProvider,
            ),
            (PermissionRequestTypes::IDLE_DETECTION, K::IdleDetection),
            (PermissionRequestTypes::MIC_STREAM, K::MicStream),
            (PermissionRequestTypes::MIDI_SYSEX, K::MidiSysex),
            (
                PermissionRequestTypes::MULTIPLE_DOWNLOADS,
                K::MultipleDownloads,
            ),
            (PermissionRequestTypes::NOTIFICATIONS, K::Notifications),
            (PermissionRequestTypes::KEYBOARD_LOCK, K::KeyboardLock),
            (PermissionRequestTypes::POINTER_LOCK, K::PointerLock),
            (
                PermissionRequestTypes::PROTECTED_MEDIA_IDENTIFIER,
                K::ProtectedMediaIdentifier,
            ),
            (
                PermissionRequestTypes::REGISTER_PROTOCOL_HANDLER,
                K::RegisterProtocolHandler,
            ),
            (PermissionRequestTypes::STORAGE_ACCESS, K::StorageAccess),
            (PermissionRequestTypes::VR_SESSION, K::VrSession),
            (
                PermissionRequestTypes::WEB_APP_INSTALLATION,
                K::WebAppInstallation,
            ),
            (
                PermissionRequestTypes::WINDOW_MANAGEMENT,
                K::WindowManagement,
            ),
            (
                PermissionRequestTypes::FILE_SYSTEM_ACCESS,
                K::FileSystemAccess,
            ),
            (
                PermissionRequestTypes::LOCAL_NETWORK_ACCESS_DEPRECATED,
                K::LocalNetworkAccessDeprecated,
            ),
            (PermissionRequestTypes::LOCAL_NETWORK, K::LocalNetwork),
            (PermissionRequestTypes::LOOPBACK_NETWORK, K::LoopbackNetwork),
            (PermissionRequestTypes::SENSORS, K::Sensors),
            (PermissionRequestTypes::AMBIENT_LOGIN, K::AmbientLogin),
        ];
        assert_eq!(cef.len(), TABLE.len());
        for (c, k) in cef {
            assert_eq!(PermissionKind::from_bit(c.get_raw()), k, "{k:?}");
        }
    }

    #[test]
    fn decode_lists_every_set_bit() {
        assert_eq!(decode(0), vec![]);
        assert_eq!(decode(1 << 8), vec![K::Geolocation]);
        assert_eq!(
            decode((1 << 2) | (1 << 12) | (1 << 31)),
            vec![K::CameraStream, K::MicStream, K::Unknown(1 << 31)]
        );
        assert_eq!(decode(u32::MAX).len(), 32);
    }

    #[test]
    fn only_pointer_lock_alone_is_allowed() {
        assert!(prompt_allowed(1 << 17));
        assert!(!prompt_allowed(0));
        assert!(
            !prompt_allowed((1 << 17) | (1 << 8)),
            "pointer lock + geolocation"
        );
        assert!(
            !prompt_allowed((1 << 17) | (1 << 30)),
            "pointer lock + unknown bit"
        );
        for bit in 0..32 {
            if bit != 17 {
                assert!(!prompt_allowed(1 << bit), "bit {bit}");
            }
        }
    }

    #[test]
    fn clipboard_is_not_the_sanitized_write() {
        let name = K::Clipboard.policy_name().unwrap();
        assert_ne!(name, "clipboard-sanitized-write");
        assert!(!is_allowed(name));
        assert!(!prompt_allowed(1 << 4));
    }

    #[test]
    fn denied_kinds_by_name() {
        for k in [
            K::Geolocation,
            K::Notifications,
            K::CameraStream,
            K::MicStream,
        ] {
            assert!(!is_allowed(k.policy_name().unwrap()), "{k:?}");
        }
        assert!(is_allowed(K::PointerLock.policy_name().unwrap()));
        assert_eq!(K::Unknown(1 << 30).policy_name(), None);
    }
}
