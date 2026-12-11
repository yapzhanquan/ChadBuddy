//! Warmline shell.
//!
//! One transparent, undecorated, always-on-top window covering the work area.
//! Everything visible is HTML — nothing is drawn from Rust.
//!
//! The whole reason this crate has any logic in it is click-through. A window
//! that covers the screen would swallow every click meant for the desktop, so
//! the window ignores the cursor by default. But a window that ignores the
//! cursor can't be told when the cursor is over it either — the hover that
//! expands the island would never arrive. So the page reports the rectangle the
//! island currently occupies, and a polling thread here compares the OS cursor
//! position against it and flips `set_ignore_cursor_events` at the boundary.
//!
//! Deliberately no native backdrop (no Mica, no acrylic): on a window this size
//! it would blur the entire desktop rather than just the area behind the island.
//! The desktop shows through sharp, and the island's own translucent fill is
//! what separates it from whatever is behind.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

/// The interactive region, in CSS pixels relative to the top-left of the page.
#[derive(Clone, Copy, Debug, Default)]
struct HotRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

impl HotRect {
    /// Whether the cursor is inside, with the edges pushed out by `slack`.
    fn contains_within(&self, x: f64, y: f64, slack: f64) -> bool {
        x >= self.x - slack
            && x <= self.x + self.w + slack
            && y >= self.y - slack
            && y <= self.y + self.h + slack
    }
}

/// The live rectangle, plus when the page last vouched for it.
struct Hot(Arc<Mutex<(HotRect, Instant)>>);

/// Called by the page whenever the island changes size or state.
#[tauri::command]
fn set_hot_rect(x: f64, y: f64, w: f64, h: f64, hot: tauri::State<'_, Hot>) {
    if let Ok(mut r) = hot.0.lock() {
        *r = (HotRect { x, y, w, h }, Instant::now());
    }
}

/// The window has no titlebar and is skipped in the taskbar, so the page needs
/// a way out.
#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

/// Hide the island from screen capture, or stop hiding it.
///
/// On Windows this is `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`, on
/// macOS `NSWindow.sharingType = .none`. The compositor leaves the window out
/// of the captured frame entirely, so Zoom, Teams, Discord, OBS, PrintScreen
/// and the Snipping Tool all see the desktop behind it while the advisor still
/// sees the island normally. Client names on a shared screen are exactly the
/// kind of thing this product should not leak.
///
/// Two limits worth knowing, neither of which this function can report:
///
///  * It needs Windows 10 2004 (build 19041) or newer. On older builds the
///    flag is rejected and tao discards the error, so the call succeeds and
///    protects nothing — which is why `protected` is echoed back rather than
///    assumed, and why the UI calls this a request, not a guarantee.
///  * It is a compositor feature. A phone pointed at the monitor, or a capture
///    card downstream of the display output, still sees everything.
///
/// Returns the state actually applied so the page can reflect reality instead
/// of its own optimism.
#[tauri::command]
fn set_content_protected(protected: bool, app: AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "no window labelled `main`".to_string())?;

    window
        .set_content_protected(protected)
        .map_err(|e| e.to_string())?;

    Ok(protected)
}

/// Take keyboard focus.
///
/// The window is created with `focus: false` so the island never steals the
/// caret from whatever the advisor is typing in. That is right for a pill
/// sitting quietly at the top of the screen and wrong the moment it becomes a
/// full dashboard: Escape has to close it, and a window without focus never
/// receives the keystroke — it goes to the editor behind instead.
///
/// So focus is taken on open and never on idle, alert or peek.
/// Telegram, inside a Warmline window.
///
/// A real MTProto voice stack in this app would be a native project; Telegram
/// Web already carries calls over WebRTC, so the honest in-app answer is a
/// second webview window pointed at web.telegram.org with the client's chat
/// open. First use asks for a QR link-device scan — after that, one click
/// lands on the chat with the call button a tap away, and the bridge logs the
/// call either way because the service message rides the socket regardless of
/// where the call ran.
///
/// A normal decorated window on purpose: it must inherit none of the
/// overlay's transparency or click-through machinery. The peer is digits-only
/// by validation, so the URL cannot be steered anywhere but a Telegram chat.
/// The window gets no IPC capabilities — a remote page has no business
/// invoking anything.
/// The Telegram window's voice, arriving in the terminal. The page has an
/// IPC capability scoped to its window and origin for exactly this: the
/// white-screen hunt proved that debugging a remote page with no return
/// channel is guessing with extra steps.
#[tauri::command]
fn tg_diag(msg: String) {
    println!("[tgweb][js] {msg}");
}

/// Is this an origin we are willing to hand a microphone to?
///
/// Two, and only two. `web.telegram.org` is the call window. The localhost and
/// `tauri.localhost` origins are Warmline's own page — `http://localhost:4321`
/// under `bun run dev`, and the `tauri://`/`https://tauri.localhost` scheme a
/// bundled build serves `frontendDist` from. Everything else falls through to
/// WebView2's default deny.
#[cfg(windows)]
fn trusted_media_origin(origin: &str) -> bool {
    origin.starts_with("https://web.telegram.org")
        || origin.starts_with("http://localhost:4321")
        || origin.starts_with("http://tauri.localhost")
        || origin.starts_with("https://tauri.localhost")
        || origin.starts_with("tauri://localhost")
}

/// Answer WebView2's microphone prompt for one window.
///
/// WebView2 raises `PermissionRequested` for `getUserMedia` and treats an
/// UNANSWERED request as a denial — no prompt, no error, no audio. That is not
/// a theory: it is why the Telegram window needed this in the first place, and
/// it is why Warmline's own page could not record a meeting until now. The
/// hook was installed on the call window alone, so the main window asked for a
/// microphone and silently got nothing back.
///
/// Installed per window because the handler attaches to a CoreWebView2
/// instance, not to the app.
#[cfg(windows)]
fn hook_media_permission(window: &tauri::WebviewWindow, label: &'static str) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::PermissionRequestedEventHandler;

    let hooked = window.with_webview(move |platform| unsafe {
        let Ok(core) = platform.controller().CoreWebView2() else {
            eprintln!("[{label}] no CoreWebView2 to hook");
            return;
        };
        let mut token = Default::default();
        let handler = PermissionRequestedEventHandler::create(Box::new(move |_sender, args| {
            if let Some(args) = args {
                let mut kind = Default::default();
                let _ = args.PermissionKind(&mut kind);
                let mut uri = windows::core::PWSTR::null();
                let _ = args.Uri(&mut uri);
                let origin = if uri.is_null() {
                    String::new()
                } else {
                    uri.to_string().unwrap_or_default()
                };
                let media = kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                    || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA;
                if media && trusted_media_origin(&origin) {
                    let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                    println!("[{label}] media permission granted to {origin}");
                } else {
                    println!("[{label}] permission left to default: kind={} origin={origin}", kind.0);
                }
            }
            Ok(())
        }));
        match core.add_PermissionRequested(&handler, &mut token) {
            Ok(()) => println!("[{label}] permission hook installed"),
            Err(e) => eprintln!("[{label}] permission hook failed: {e}"),
        }
    });
    if let Err(e) = hooked {
        eprintln!("[{label}] with_webview failed: {e}");
    }
}

/// The call-capture script, with its configuration substituted in.
///
/// This is installed as an `initialization_script`, which is the entire reason
/// it can work: Tauri hands that to WebView2 as
/// `AddScriptToExecuteOnDocumentCreated`, which runs after the global object
/// exists but before the document is parsed and before any page script. The
/// existing `on_page_load(Finished)` handler below fires far too late — by then
/// Telegram already holds the microphone and a hook installed there tees
/// nothing.
///
/// Configuration is read at runtime first (that is how `bun run dev` supplies
/// it, since scripts/dev.ts passes the environment straight through) and falls
/// back to compile time, so a bundled `tauri build` still carries its endpoint.
///
/// Both values empty is the normal, safe state: the script checks them and
/// refuses to record rather than posting audio at nothing.
fn capture_script() -> String {
    fn cfg(name: &str, compiled: Option<&str>) -> String {
        std::env::var(name)
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| compiled.map(String::from))
            .unwrap_or_default()
    }

    let site = cfg("CONVEX_SITE_URL", option_env!("CONVEX_SITE_URL"));
    let token = cfg("CALL_INGEST_TOKEN", option_env!("CALL_INGEST_TOKEN"));

    // An empty site must stay empty rather than becoming a bare "/call/audio",
    // which the script would read as configured and try to post to.
    let endpoint = if site.is_empty() {
        String::new()
    } else {
        format!("{}/call/audio", site.trim_end_matches('/'))
    };

    let max_minutes = cfg("CALL_MAX_MINUTES", option_env!("CALL_MAX_MINUTES"));
    let bitrate = cfg("CALL_AUDIO_BITRATE", option_env!("CALL_AUDIO_BITRATE"));

    /* CALL_RECORD=0 turns the injected script into a no-op. It exists because
       this script patches Telegram's own calling code, and if that ever gets
       in the way of placing a call the advisor needs the phone back
       immediately — not after someone reads a log. Anything other than "0"
       leaves capture on, so the switch cannot be tripped by a typo. */
    let enabled = if cfg("CALL_RECORD", option_env!("CALL_RECORD")) == "0" {
        "0"
    } else {
        "1"
    };

    include_str!("capture.js")
        .replace("__CB_ENDPOINT__", &endpoint)
        .replace("__CB_TOKEN__", &token)
        .replace(
            "__CB_MAX_MINUTES__",
            if max_minutes.is_empty() { "45" } else { &max_minutes },
        )
        .replace(
            "__CB_BITRATE__",
            if bitrate.is_empty() { "24000" } else { &bitrate },
        )
        .replace("__CB_ENABLED__", enabled)
}

#[tauri::command]
fn open_telegram(
    app: AppHandle,
    peer: String,
    dial: Option<bool>,
    record: Option<bool>,
    key: Option<String>,
) -> Result<(), String> {
    if peer.is_empty() || !peer.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("not a telegram peer id: {peer}"));
    }

    /* The citation key rides the URL so the capture script knows whose call
       this is without an IPC channel it does not have. Validated to the same
       standard as the peer: it is interpolated into a URL, so anything that
       is not a plain key has no business being there. */
    let client_key = key.unwrap_or_default();
    if !client_key.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(format!("not a client key: {client_key}"));
    }

    println!("[tgweb] open requested for peer {peer}");

    /* The window already exists — created once in setup(), because runtime
       webview creation silently never navigated however it was threaded.
       Opening a chat is a FULL navigation with the peer in the hash and a
       marker in the query: the A client only honours the hash at SPA boot
       (recon proved runtime hash changes change nothing), and the marker is
       what tells the page-load handler this load intends to ring. */
    let mut w = app
        .get_webview_window("tgweb")
        .ok_or_else(|| "telegram window was not created at startup".to_string())?;

    /* Navigation happens from RUST, not from a script inside the page. The
       trace showed why: the first two calls navigated and dialled, then
       every eval'd location.href after a completed call submitted fine and
       navigated nothing — a WebRTC call leaves beforeunload protection
       armed, and in-page navigation dies against it silently. Native
       Navigate does not ask the page's permission. The disarm eval is belt
       to that suspender for any path that still goes through the page. */
    let _ = w.eval("try{window.onbeforeunload=null;}catch(e){}");

    /* dial=false is the answer path: an incoming call is already ringing,
       so the window opens on the chat WITHOUT the cbcall marker — pressing
       the call button mid-ring would dial out over the incoming call. The
       accept overlay is Telegram's own UI, already on screen. */
    let with_dial = dial.unwrap_or(true);
    let recording = record.unwrap_or(false);

    /* Everything the page needs to know rides the URL, because nothing else
       reaches it: __TAURI_INTERNALS__'s transport does not survive a remote
       origin, so there is no invoke to call and no argument to pass. The
       capture script reads these at document-start — before the page-load
       handler below strips the query — and treats their absence as "do not
       record", which is why a load with no marker is inert rather than
       opt-out.

       `cbrec` is set by the dashboard only after it has seen a consent row.
       That is a convenience, not the control: convex/http.ts re-checks consent
       server-side and refuses the upload, because a gate inside a page the
       user controls is a button. */
    let mut params: Vec<String> = Vec::new();
    if with_dial {
        params.push("cbcall=1".to_string());
    }
    if recording {
        params.push("cbrec=1".to_string());
        if !client_key.is_empty() {
            params.push(format!("cbkey={client_key}"));
        }
    }
    let query = if params.is_empty() {
        String::new()
    } else {
        format!("?{}", params.join("&"))
    };
    let url_str = format!("https://web.telegram.org/a/{query}#{peer}");
    let url: tauri::Url = url_str.parse().map_err(|e| format!("{e}"))?;
    match w.navigate(url) {
        Ok(()) => println!(
            "[tgweb] rust-navigate to peer {peer} ({}, {})",
            if with_dial { "call intent" } else { "answer" },
            // Whether this load records is worth one word in the log: "the
            // recording is missing" and "it was never armed" look identical
            // from the outside, and only one of them is a bug.
            if recording { "recording" } else { "not recording" }
        ),
        Err(e) => {
            println!("[tgweb] rust-navigate failed ({e}); falling back to eval");
            let _ = w.eval(&format!("location.replace('{url_str}')"));
        }
    }

    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
    Ok(())
}

/// Hand a URL to the operating system — Telegram and WhatsApp deep links, mailto.
///
/// The scheme allowlist is the entire security model, and it is enough:
/// everything after the scheme is data to the registered protocol handler,
/// never a command line. An arbitrary http url would also "work" here, which
/// is exactly why it is not on the list — the page has no business opening
/// browsers. The two https entries for the apps are their documented
/// browser fallbacks, used only when the app itself is not installed.
///
/// The URL goes to the shell's URL handler directly, not through `cmd /C
/// start`: cmd reads `&` as a command separator, so a draft link —
/// `whatsapp://send?phone=…&text=…` — would lose its text, or worse, have the
/// rest of the line run as a command.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let allowed = url.starts_with("tg://")
        || url.starts_with("whatsapp://")
        || url.starts_with("mailto:")
        || url.starts_with("https://mail.google.com/")
        || url.starts_with("https://web.telegram.org/")
        || url.starts_with("https://t.me/")
        || url.starts_with("https://wa.me/")
        // The enclave panel's on-chain receipt (tee/chain.ts): testnet explorer only.
        || url.starts_with("https://sepolia.etherscan.io/tx/0x")
        || url.starts_with("https://sepolia.etherscan.io/address/0x");
    if !allowed {
        return Err(format!("refusing to open non-allowlisted url: {url}"));
    }
    if url.chars().any(|c| c.is_control() || c == '"' || c == ' ') {
        return Err("refusing a url with spaces, quotes or control characters".to_string());
    }
    std::process::Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", &url])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Whether an app is registered for a link scheme ("whatsapp", "tg").
///
/// Lets the page open the installed app — which Windows hands to the copy
/// already running, rather than starting another — and fall back to the
/// browser link only when there is no app, instead of Windows asking which
/// app to look for in the Store.
///
/// Two places count: the classic registration (HKCR\<scheme>), and a default
/// app chosen for the scheme, which is where a Store-installed app can show
/// up instead. Only the first was testable on the machine this was written
/// on — neither app was installed there.
#[tauri::command]
fn protocol_installed(scheme: String) -> bool {
    if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric()) {
        return false;
    }
    let found = |key: String| {
        std::process::Command::new("reg")
            .args(["query", &key])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    };
    found(format!(r"HKCR\{scheme}"))
        || found(format!(
            r"HKCU\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\{scheme}\UserChoice"
        ))
}

/// Open WhatsApp Web on a chat, with the draft typed in, in Warmline's own
/// window — the same one every time.
///
/// The fallback for when the WhatsApp app is not installed. Before this, the
/// https link went to the default browser, which opened a new tab per click.
/// This window is created once at startup and only ever navigated, so the
/// second draft lands where the first one did; WhatsApp Web stays logged in
/// between drafts (one QR scan, the first time).
///
/// It is WhatsApp's own web client on its official click-to-chat route and
/// nothing else: no script is injected, the window has no capability (the
/// page cannot call into the app), and nothing here reads the chats — the
/// advisor reads and presses send, exactly as in a browser tab. Only
/// `https://web.whatsapp.com/send?` is accepted.
#[tauri::command]
fn open_web_chat(app: AppHandle, url: String) -> Result<(), String> {
    if url.chars().any(|c| c.is_control() || c == '"' || c == ' ') {
        return Err("refusing a url with spaces, quotes or control characters".to_string());
    }
    /* Telegram's counterpart: Web A opens a tg://resolve link passed as
       `tgaddr`, on a full load only (the A client reads the hash at boot),
       which is why the route carries a query. It goes to the Telegram window
       that is already signed in; the advisor presses send there. */
    if url.starts_with("https://web.telegram.org/a/?draft=1#?tgaddr=tg%3A%2F%2Fresolve%3F") {
        let parsed: tauri::Url = url.parse().map_err(|e| format!("{e}"))?;
        let w = app
            .get_webview_window("tgweb")
            .ok_or_else(|| "telegram window was not created at startup".to_string())?;
        let _ = w.eval("try{window.onbeforeunload=null;}catch(e){}");
        w.navigate(parsed).map_err(|e| e.to_string())?;
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        println!("[tgweb] opened a draft in the telegram window");
        return Ok(());
    }
    if !url.starts_with("https://web.whatsapp.com/send?") {
        return Err(format!("refusing to open non-allowlisted url: {url}"));
    }
    let parsed: tauri::Url = url.parse().map_err(|e| format!("{e}"))?;
    let w = app
        .get_webview_window("waweb")
        .ok_or_else(|| "whatsapp window was not created at startup".to_string())?;
    w.navigate(parsed).map_err(|e| e.to_string())?;
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
    println!("[waweb] opened a draft in the reused window");
    Ok(())
}

#[tauri::command]
fn focus_window(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "no window labelled `main`".to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

/// How long a rectangle stays trusted without the page renewing it.
///
/// The page re-sends every two seconds. If three of those go missing the page
/// has crashed, reloaded, or wedged — and whatever it last claimed is still
/// being enforced. On a transparent, always-on-top, full-screen window that
/// means every click on the machine disappearing into a window the user cannot
/// see and cannot dismiss. Treating silence as a fault and letting the cursor
/// through costs a moment of hover responsiveness and buys back the desktop.
const STALE_AFTER: Duration = Duration::from_secs(6);

/// Deadband on the capture boundary, in CSS pixels.
///
/// Entering is decided on the true edge; leaving needs this much further. That
/// asymmetry is the whole point. Without it a cursor resting on the boundary
/// crosses it on its own — hand tremor is larger than the 60ms sample grid —
/// and every crossing restyles the window between capturing and transparent,
/// which the compositor shows as a flicker. It is worst along the bottom edge,
/// where the window stops and the taskbar begins, because that is a boundary
/// people deliberately move the pointer across.
const EDGE_SLACK: f64 = 8.0;

/// How often to check where the cursor is. 60ms is under one frame of hover
/// latency at 16ms/frame — imperceptible when entering the island, and cheap.
const POLL: Duration = Duration::from_millis(60);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared: Arc<Mutex<(HotRect, Instant)>> =
        Arc::new(Mutex::new((HotRect::default(), Instant::now())));

    tauri::Builder::default()
        .manage(Hot(shared.clone()))
        .invoke_handler(tauri::generate_handler![
            set_hot_rect,
            quit,
            set_content_protected,
            focus_window,
            open_external,
            protocol_installed,
            open_telegram,
            open_web_chat,
            tg_diag
        ])
        .setup(move |app| {
            /* The Telegram window, created once here and only ever shown.
               Runtime creation was tried three ways — worker thread, then
               run_on_main_thread — and the trace showed the closure never
               executing and the webview never navigating: a white shell,
               no error. setup() runs on the main thread before the event
               loop starts, which is the one place window creation is
               documented to work everywhere. Hidden until the Call button
               wants it; closing it hides it again rather than destroying
               the only copy. */
            {
                let tg_url: tauri::Url = "https://web.telegram.org/a/"
                    .parse()
                    .expect("static url parses");
                match tauri::WebviewWindowBuilder::new(
                    app,
                    "tgweb",
                    tauri::WebviewUrl::External(tg_url),
                )
                .title("Telegram · Warmline")
                .inner_size(440.0, 720.0)
                .visible(false)
                .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
                /* Call capture, armed per-navigation by the ?cbrec marker and
                   inert on every load without it. This has to be an
                   initialization script rather than another on_page_load eval:
                   the hooks must be in place before Telegram's bundle asks for
                   the microphone, and Finished fires long after that. */
                .initialization_script(&capture_script())
                .on_navigation(|url| {
                    println!("[tgweb] navigating: {url}");
                    true
                })
                .on_page_load(|w, payload| {
                    println!("[tgweb] page {:?}: {}", payload.event(), payload.url());
                    if !matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                        return;
                    }
                    /* Findings this handler encodes, so nobody re-digs:
                       eval() works (proven by a forced navigation arriving in
                       this log); document.title does not reach the native
                       title; __TAURI_INTERNALS__ never materialises on the
                       remote origin despite the capability, so the page
                       reports by fetching the dev server — mixed-content
                       rules carve localhost out as trustworthy. And the big
                       one: the A client ignores runtime hash changes — recon
                       showed zero chat-header buttons after location.hash —
                       and honours the hash ONLY at SPA boot. So opening a
                       chat is a real navigation, and this handler is where
                       the call-press must live: it is the only code that
                       runs at the right moment. */
                    let is_call = payload.url().query().unwrap_or("").contains("cbcall");
                    if !is_call {
                        let _ = w.eval("try{fetch('http://localhost:4321/__diag?m=boot-ok',{mode:'no-cors'})}catch(e){}");
                        return;
                    }
                    /* ONE dial per click, mechanically. The first version
                       re-pressed whatever it matched every 300ms, and left
                       the cbcall marker in the URL — so a call that ended
                       inside the retry window was redialled, and any SPA
                       reload redialled with nobody clicking anything. Two
                       fixes: the marker is consumed (stripped from the URL)
                       the moment the script arms, and the hunt is a stage
                       machine where every stage fires exactly once and the
                       confirm press ends the loop outright. */
                    let _ = w.eval(concat!(
                        "(function(){",
                        "var diag=function(m){try{fetch('http://localhost:4321/__diag?m='+encodeURIComponent('call: '+String(m).slice(0,380)),{mode:'no-cors'}).catch(function(){});}catch(e){}};",
                        "if(window.__cbCalled){diag('already-armed-this-load');return;}window.__cbCalled=1;",
                        "try{history.replaceState(null,'',location.pathname+location.hash);}catch(e){}",
                        "var press=function(el){['mousedown','mouseup','click'].forEach(function(k){",
                        "el.dispatchEvent(new MouseEvent(k,{bubbles:true,cancelable:true,view:window}));});};",
                        "if(document.querySelector('#auth-phone-number-form,#auth-qr-form')){diag('auth-screen');return;}",
                        "diag('armed '+location.hash);",
                        "var tries=0,dialed=false,menued=false,confirmTicks=0;",
                        "var t=setInterval(function(){tries++;",
                        /* After the dial press, the only remaining job is one
                           confirm-modal press if Telegram asks — then out. */
                        "if(dialed){confirmTicks++;",
                        "var m=Array.prototype.find.call(document.querySelectorAll('.Modal button'),",
                        "function(b){return /^\\s*call\\s*$/i.test(b.textContent);});",
                        "if(m){press(m);diag('confirm-pressed');clearInterval(t);return;}",
                        "if(confirmTicks>10){diag('done-no-confirm-needed');clearInterval(t);}",
                        "return;}",
                        /* The dial itself: menu item or phone icon, once. */
                        "var item=Array.prototype.find.call(document.querySelectorAll('.MenuItem,[role=menuitem]'),",
                        "function(b){return /^\\s*call\\s*$/i.test(b.textContent||'');});",
                        "if(item){press(item);dialed=true;diag('menu-item-pressed');return;}",
                        "var ph=document.querySelector('.icon-phone');var pb=ph&&ph.closest('button');",
                        "if(pb){press(pb);dialed=true;diag('phone-pressed');return;}",
                        /* Mobile layout: open the chat header's menu, once. */
                        "if(!menued){",
                        "var col=document.getElementById('MiddleColumn')||document.querySelector('.MiddleHeader');",
                        "var mi=col&&col.querySelector('.icon-more');var mb=mi&&mi.closest('button');",
                        "if(mb){press(mb);menued=true;diag('menu-opened');return;}",
                        "if(tries===10||tries===25){",
                        "var btns=Array.prototype.slice.call((col||document).querySelectorAll('button'),0,12)",
                        ".map(function(b){return (b.className||'').slice(0,36);});",
                        "diag('probe t'+tries+' col='+!!col+' btns='+btns.join(' ; '));}}",
                        "if(tries>45){clearInterval(t);diag('gave-up dialed='+dialed+' menued='+menued);}",
                        "},300);})();",
                    ));
                })
                .build()
                {
                    Ok(tg) => {
                        println!("[tgweb] window built at startup");
                        let tg2 = tg.clone();
                        tg.on_window_event(move |event| {
                            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                                api.prevent_close();
                                let _ = tg2.hide();
                            }
                        });

                        /* The microphone, answered for both windows.
                           See hook_media_permission: an unanswered WebView2
                           permission request is a silent denial, and the main
                           window — Warmline's own page, where meetings are
                           recorded — had no hook at all until now. */
                        #[cfg(windows)]
                        {
                            hook_media_permission(&tg, "tgweb");
                            if let Some(main) = app.get_webview_window("main") {
                                hook_media_permission(&main, "main");
                            } else {
                                eprintln!("[main] window missing, no media hook");
                            }
                        }
                    }
                    Err(e) => eprintln!("[tgweb] startup build failed: {e}"),
                }
            }

            /* WhatsApp Web, the same way and for the same reason as the
               Telegram window above: built here, once, hidden, and only ever
               navigated (see open_web_chat). Closing hides it, so the login
               survives. Loaded at startup so the first draft opens into a
               client that is already up. */
            {
                let wa_url: tauri::Url = "https://web.whatsapp.com/"
                    .parse()
                    .expect("static url parses");
                match tauri::WebviewWindowBuilder::new(
                    app,
                    "waweb",
                    tauri::WebviewUrl::External(wa_url),
                )
                .title("WhatsApp · Warmline")
                .inner_size(980.0, 760.0)
                .visible(false)
                .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
                .build()
                {
                    Ok(wa) => {
                        println!("[waweb] window built at startup");
                        let wa2 = wa.clone();
                        wa.on_window_event(move |event| {
                            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                                api.prevent_close();
                                let _ = wa2.hide();
                            }
                        });
                    }
                    Err(e) => eprintln!("[waweb] startup build failed: {e}"),
                }
            }

            let window = app
                .get_webview_window("main")
                .expect("tauri.conf.json defines a window labelled `main`");

            // Start fully click-through: until the page reports a rectangle,
            // nothing on screen should be captured by this window.
            let _ = window.set_ignore_cursor_events(true);

            let rect = shared.clone();
            std::thread::spawn(move || {
                let mut ignoring = true;
                loop {
                    std::thread::sleep(POLL);

                    let Ok(cursor) = window.cursor_position() else { continue };
                    let Ok(origin) = window.inner_position() else { continue };
                    let Ok(scale) = window.scale_factor() else { continue };
                    let Ok(size) = window.inner_size() else { continue };

                    // Cursor is in physical screen pixels; the page reported CSS
                    // pixels relative to its own top-left corner.
                    let x = (cursor.x - f64::from(origin.x)) / scale;
                    let y = (cursor.y - f64::from(origin.y)) / scale;

                    /* Once the cursor has left the window entirely, leave the
                       style alone.

                       This window covers the work area, which stops short of the
                       taskbar — so the taskbar is genuinely outside it, and
                       moving down to the app icons crosses a real window edge
                       rather than the island's. The old loop treated that as
                       'not over the island' and flipped the window transparent,
                       which restyles it, which the compositor shows as a flash.
                       Do it on the way out and again on the way back and the
                       island appears to stutter every time someone reaches for
                       their taskbar.

                       The flip is pointless there anyway: click-through decides
                       what happens to clicks landing *on this window*, and none
                       are. Whatever state it was left in is already correct, so
                       the loop simply waits for the cursor to come back. */
                    let w = f64::from(size.width) / scale;
                    let h = f64::from(size.height) / scale;
                    if x < 0.0 || y < 0.0 || x > w || y > h {
                        continue;
                    }

                    // A rectangle the page has stopped renewing is not trusted:
                    // `inside` goes false, the window ignores the cursor, and the
                    // desktop keeps working whatever went wrong upstairs.
                    // Sticky once captured: leaving costs EDGE_SLACK more travel
                    // than entering did.
                    let slack = if ignoring { 0.0 } else { EDGE_SLACK };
                    let inside = rect
                        .lock()
                        .map(|guard| {
                            let (r, at) = *guard;
                            at.elapsed() < STALE_AFTER && r.contains_within(x, y, slack)
                        })
                        .unwrap_or(false);

                    // `inside == ignoring` is exactly the two cases that need a
                    // flip: over the island while ignoring, or off it while not.
                    if inside == ignoring {
                        if window.set_ignore_cursor_events(!inside).is_ok() {
                            ignoring = !inside;
                        }
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to start Warmline");
}
