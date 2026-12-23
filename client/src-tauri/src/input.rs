//! Global hotkeys from a low-level keyboard and mouse hook (Windows).
//!
//! Unlike RegisterHotKey / the global-shortcut plugin, the hook only listens:
//! the key still reaches the focused app, so push-to-talk on a key you also
//! use in a game works. It also sees mouse buttons (middle, back, forward).
//!
//! JS sends the bindings (`input_set_bindings`), the hook matches them and
//! emits `hotkey` events `{ index, pressed }` (index into the binding list).
//! Keystrokes that don't match a binding never leave this module.
//!
//! Shortcut strings use KeyboardEvent.code names, like the UI:
//! "F8", "Control+KeyV", "Mouse4", "Shift+Mouse5", "ControlRight".

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct BindingIn {
    pub shortcut: String,
}

#[derive(Serialize, Clone)]
struct HotkeyEvent {
    pub(crate) index: usize,
    pub(crate) pressed: bool,
}

/// Replaces the bindings; starts the hook on first use. "unsupported" off
/// Windows (JS then falls back to the global-shortcut plugin).
#[tauri::command]
pub fn input_set_bindings(app: tauri::AppHandle, bindings: Vec<BindingIn>) -> Result<(), String> {
    #[cfg(windows)]
    return win::set_bindings(app, bindings);
    #[cfg(not(windows))]
    {
        let _ = (app, bindings);
        Err("unsupported".into())
    }
}

#[cfg(windows)]
mod win {
    use super::{BindingIn, HotkeyEvent};
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, OnceLock};
    use tauri::{AppHandle, Emitter};
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage, HC_ACTION, KBDLLHOOKSTRUCT,
        LLKHF_EXTENDED, MSG, MSLLHOOKSTRUCT, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_MBUTTONDOWN, WM_MBUTTONUP,
        WM_SYSKEYDOWN, WM_SYSKEYUP, WM_XBUTTONDOWN, WM_XBUTTONUP,
    };

    const CTRL: u8 = 1;
    const ALT: u8 = 2;
    const SHIFT: u8 = 4;
    const SUPER: u8 = 8;

    struct Binding {
        mods: u8,
        main: String,
    }

    #[derive(Default)]
    struct State {
        bindings: Vec<Binding>,
        /// Modifier keys held right now, per physical key (left/right).
        held: Vec<&'static str>,
        /// Main keys/buttons held right now (filters key repeat).
        down: Vec<String>,
        /// Active bindings: (main key that started it, binding index).
        active: Vec<(String, usize)>,
    }

    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    static EVENTS: OnceLock<Sender<HotkeyEvent>> = OnceLock::new();
    static HOOKS: OnceLock<Result<(), String>> = OnceLock::new();

    fn state() -> &'static Mutex<State> {
        STATE.get_or_init(|| Mutex::new(State::default()))
    }

    fn modifier_bit(code: &str) -> u8 {
        match code {
            "ControlLeft" | "ControlRight" => CTRL,
            "AltLeft" | "AltRight" => ALT,
            "ShiftLeft" | "ShiftRight" => SHIFT,
            "MetaLeft" | "MetaRight" => SUPER,
            _ => 0,
        }
    }

    fn parse(shortcut: &str) -> Option<Binding> {
        let mut parts: Vec<&str> = shortcut.split('+').filter(|p| !p.is_empty()).collect();
        let main = parts.pop()?.to_string();
        let mut mods = 0;
        for p in parts {
            mods |= match p {
                "Control" => CTRL,
                "Alt" => ALT,
                "Shift" => SHIFT,
                "Super" => SUPER,
                _ => return None,
            };
        }
        Some(Binding { mods, main })
    }

    fn emit(index: usize, pressed: bool) {
        if let Some(tx) = EVENTS.get() {
            let _ = tx.send(HotkeyEvent { index, pressed });
        }
    }

    /// A key or button went down / up. Called from the hook thread; keeps the
    /// work small (the system drops hooks that answer too slowly).
    fn on_input(code: &'static str, pressed: bool) {
        let mut guard = match state().lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let s = &mut *guard;
        if pressed {
            if s.down.iter().any(|d| d == code) {
                return; // key repeat
            }
            s.down.push(code.to_string());
            // Modifiers held before this key (the key itself doesn't count).
            let held = s.held.iter().fold(0u8, |m, c| m | modifier_bit(c));
            // The most specific matching bindings win: with "F8" and
            // "Control+F8" bound, Ctrl+F8 triggers only the second one.
            // Extra modifiers are allowed (Shift held while sprinting in a
            // game must not block push-to-talk).
            let best = s
                .bindings
                .iter()
                .filter(|b| b.main == code && b.mods & held == b.mods)
                .map(|b| b.mods.count_ones())
                .max();
            if let Some(best) = best {
                for (i, b) in s.bindings.iter().enumerate() {
                    if b.main == code && b.mods & held == b.mods && b.mods.count_ones() == best {
                        s.active.push((code.to_string(), i));
                        emit(i, true);
                    }
                }
            }
            if modifier_bit(code) != 0 {
                s.held.push(code);
            }
        } else {
            s.down.retain(|d| d != code);
            s.held.retain(|c| *c != code);
            // Releasing the main key ends the binding, even if the modifiers
            // were let go first.
            s.active.retain(|(main, i)| {
                if main == code {
                    emit(*i, false);
                    false
                } else {
                    true
                }
            });
        }
    }

    unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 {
            let k = &*(lparam as *const KBDLLHOOKSTRUCT);
            let msg = wparam as u32;
            let pressed = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
            let released = msg == WM_KEYUP || msg == WM_SYSKEYUP;
            if pressed || released {
                if let Some(name) = key_code(k.vkCode, k.scanCode, k.flags & LLKHF_EXTENDED != 0) {
                    on_input(name, pressed);
                }
            }
        }
        CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
    }

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 {
            let msg = wparam as u32;
            // Mouse moves are by far the most frequent: leave them at once.
            match msg {
                WM_MBUTTONDOWN => on_input("Mouse3", true),
                WM_MBUTTONUP => on_input("Mouse3", false),
                WM_XBUTTONDOWN | WM_XBUTTONUP => {
                    let m = &*(lparam as *const MSLLHOOKSTRUCT);
                    let name = match (m.mouseData >> 16) & 0xffff {
                        1 => "Mouse4",
                        2 => "Mouse5",
                        _ => "",
                    };
                    if !name.is_empty() {
                        on_input(name, msg == WM_XBUTTONDOWN);
                    }
                }
                _ => {}
            }
        }
        CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
    }

    /// Installs the hooks on their own thread (low-level hooks are called on
    /// the installing thread, which must pump messages).
    fn start(app: AppHandle) -> Result<(), String> {
        let (tx, rx) = mpsc::channel::<HotkeyEvent>();
        let _ = EVENTS.set(tx);
        std::thread::Builder::new()
            .name("hotkey-events".into())
            .spawn(move || {
                for ev in rx {
                    let _ = app.emit("hotkey", ev);
                }
            })
            .map_err(|e| e.to_string())?;

        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        std::thread::Builder::new()
            .name("input-hook".into())
            .spawn(move || unsafe {
                let module = GetModuleHandleW(std::ptr::null());
                let kb = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), module, 0);
                let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), module, 0);
                if kb.is_null() || mouse.is_null() {
                    let _ = ready_tx.send(Err(format!("SetWindowsHookEx failed ({})", std::io::Error::last_os_error())));
                    return;
                }
                let _ = ready_tx.send(Ok(()));
                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            })
            .map_err(|e| e.to_string())?;
        ready_rx.recv().map_err(|e| e.to_string())?
    }

    pub fn set_bindings(app: AppHandle, bindings: Vec<BindingIn>) -> Result<(), String> {
        let parsed: Vec<Binding> = bindings
            .iter()
            .map(|b| parse(&b.shortcut).unwrap_or(Binding { mods: 0, main: String::new() }))
            .collect();
        {
            let mut s = match state().lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            // JS releases whatever was active; start over with the new list.
            s.active.clear();
            s.bindings = parsed;
        }
        if bindings.is_empty() && HOOKS.get().is_none() {
            return Ok(()); // nothing bound yet: no need for the hook
        }
        HOOKS.get_or_init(|| start(app)).clone()
    }

    #[cfg(test)]
    pub mod test_support {
        use super::*;
        pub fn setup(shortcuts: &[&str]) -> mpsc::Receiver<HotkeyEvent> {
            let (tx, rx) = mpsc::channel();
            let _ = EVENTS.set(tx);
            let mut s = state().lock().unwrap();
            s.bindings = shortcuts.iter().map(|x| parse(x).unwrap()).collect();
            rx
        }
        pub fn press(code: &'static str, pressed: bool) {
            on_input(code, pressed);
        }
    }

    /// Virtual key + scan code -> KeyboardEvent.code (the names Chromium uses
    /// on Windows, so they match what the settings editor captured).
    fn key_code(vk: u32, scan: u32, extended: bool) -> Option<&'static str> {
        // Keys whose scan code is ambiguous or missing.
        match vk {
            0x13 => return Some("Pause"),
            0x90 => return Some("NumLock"),
            0xAD => return Some("AudioVolumeMute"),
            0xAE => return Some("AudioVolumeDown"),
            0xAF => return Some("AudioVolumeUp"),
            0xB0 => return Some("MediaTrackNext"),
            0xB1 => return Some("MediaTrackPrevious"),
            0xB2 => return Some("MediaStop"),
            0xB3 => return Some("MediaPlayPause"),
            _ => {}
        }
        let code = if extended {
            match scan {
                0x1C => "NumpadEnter",
                0x1D => "ControlRight",
                0x35 => "NumpadDivide",
                0x37 => "PrintScreen",
                0x38 => "AltRight",
                0x47 => "Home",
                0x48 => "ArrowUp",
                0x49 => "PageUp",
                0x4B => "ArrowLeft",
                0x4D => "ArrowRight",
                0x4F => "End",
                0x50 => "ArrowDown",
                0x51 => "PageDown",
                0x52 => "Insert",
                0x53 => "Delete",
                0x5B => "MetaLeft",
                0x5C => "MetaRight",
                0x5D => "ContextMenu",
                // 0x2A / 0x36 extended are the fake Shift presses Windows
                // sends around numpad navigation keys: ignore.
                _ => return None,
            }
        } else {
            match scan {
                0x01 => "Escape",
                0x02 => "Digit1",
                0x03 => "Digit2",
                0x04 => "Digit3",
                0x05 => "Digit4",
                0x06 => "Digit5",
                0x07 => "Digit6",
                0x08 => "Digit7",
                0x09 => "Digit8",
                0x0A => "Digit9",
                0x0B => "Digit0",
                0x0C => "Minus",
                0x0D => "Equal",
                0x0E => "Backspace",
                0x0F => "Tab",
                0x10 => "KeyQ",
                0x11 => "KeyW",
                0x12 => "KeyE",
                0x13 => "KeyR",
                0x14 => "KeyT",
                0x15 => "KeyY",
                0x16 => "KeyU",
                0x17 => "KeyI",
                0x18 => "KeyO",
                0x19 => "KeyP",
                0x1A => "BracketLeft",
                0x1B => "BracketRight",
                0x1C => "Enter",
                0x1D => "ControlLeft",
                0x1E => "KeyA",
                0x1F => "KeyS",
                0x20 => "KeyD",
                0x21 => "KeyF",
                0x22 => "KeyG",
                0x23 => "KeyH",
                0x24 => "KeyJ",
                0x25 => "KeyK",
                0x26 => "KeyL",
                0x27 => "Semicolon",
                0x28 => "Quote",
                0x29 => "Backquote",
                0x2A => "ShiftLeft",
                0x2B => "Backslash",
                0x2C => "KeyZ",
                0x2D => "KeyX",
                0x2E => "KeyC",
                0x2F => "KeyV",
                0x30 => "KeyB",
                0x31 => "KeyN",
                0x32 => "KeyM",
                0x33 => "Comma",
                0x34 => "Period",
                0x35 => "Slash",
                0x36 => "ShiftRight",
                0x37 => "NumpadMultiply",
                0x38 => "AltLeft",
                0x39 => "Space",
                0x3A => "CapsLock",
                0x3B => "F1",
                0x3C => "F2",
                0x3D => "F3",
                0x3E => "F4",
                0x3F => "F5",
                0x40 => "F6",
                0x41 => "F7",
                0x42 => "F8",
                0x43 => "F9",
                0x44 => "F10",
                0x46 => "ScrollLock",
                0x47 => "Numpad7",
                0x48 => "Numpad8",
                0x49 => "Numpad9",
                0x4A => "NumpadSubtract",
                0x4B => "Numpad4",
                0x4C => "Numpad5",
                0x4D => "Numpad6",
                0x4E => "NumpadAdd",
                0x4F => "Numpad1",
                0x50 => "Numpad2",
                0x51 => "Numpad3",
                0x52 => "Numpad0",
                0x53 => "NumpadDecimal",
                0x56 => "IntlBackslash",
                0x57 => "F11",
                0x58 => "F12",
                0x59 => "NumpadEqual",
                0x64 => "F13",
                0x65 => "F14",
                0x66 => "F15",
                0x67 => "F16",
                0x68 => "F17",
                0x69 => "F18",
                0x6A => "F19",
                0x6B => "F20",
                0x6C => "F21",
                0x6D => "F22",
                0x6E => "F23",
                0x70 => "KanaMode",
                0x73 => "IntlRo",
                0x76 => "F24",
                0x79 => "Convert",
                0x7B => "NonConvert",
                0x7D => "IntlYen",
                _ => return None,
            }
        };
        Some(code)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::win::test_support::*;

    #[test]
    fn matching() {
        let rx = setup(&["F8", "Control+F8", "Mouse4", "ControlRight"]);
        let next = || rx.try_recv().ok().map(|e| (e.index, e.pressed));
        press("F8", true);
        press("F8", true); // repeat
        press("F8", false);
        assert_eq!(next(), Some((0, true)));
        assert_eq!(next(), Some((0, false)));
        assert_eq!(next(), None);
        // Ctrl+F8: only the more specific binding (ControlRight fires as itself first).
        press("ControlLeft", true);
        press("F8", true);
        press("ControlLeft", false);
        press("F8", false);
        assert_eq!(next(), Some((1, true)));
        assert_eq!(next(), Some((1, false)));
        // Lone modifier + extra modifier allowed for Mouse4.
        press("ControlRight", true);
        press("Mouse4", true);
        press("Mouse4", false);
        press("ControlRight", false);
        assert_eq!(next(), Some((3, true)));
        assert_eq!(next(), Some((2, true)));
        assert_eq!(next(), Some((2, false)));
        assert_eq!(next(), Some((3, false)));
        assert_eq!(next(), None);
    }
}
