/*
 * Call capture, injected into the Telegram window before Telegram's own code.
 *
 * This runs as a Tauri `initialization_script`, which reaches WebView2 as
 * AddScriptToExecuteOnDocumentCreated: after the global object exists, before
 * the document is parsed, before any page script. That ordering is the whole
 * reason this file can work — by the time `on_page_load(Finished)` fires,
 * Telegram has long since taken the microphone, and a hook installed then
 * would tee nothing.
 *
 * ── what this is, and what it is not ────────────────────────────────────────
 *
 * A Telegram call is encrypted in transit and decrypted at the endpoint, which
 * is this renderer. Recording it here is what any call recorder does; nothing
 * in this file touches a key or weakens a transport. The constraint that
 * matters is the other person's consent, and that is enforced server-side in
 * convex/http.ts before a single byte is stored — never here, because a gate
 * living in a page the user controls is a button, not a gate.
 *
 * Recording arms on every load of this origin and asks the server, at the
 * moment a call starts, whether THIS call may be recorded. It used to arm only
 * when ChadBuddy navigated the window with a marker, which meant a call
 * answered inside the Telegram window — most incoming calls — recorded nothing
 * and said nothing about it.
 *
 * ── the three things that are easy to get wrong ─────────────────────────────
 *
 * 1. NEVER put a MediaRecorder directly on a WebRTC track. Opus DTX sends
 *    nothing during silence, so a file recorded straight off the remote track
 *    is SHORTER than wall-clock by a variable amount. Every timestamp derived
 *    from it then drifts, the two speakers interleave wrongly, and it happens
 *    silently. Routing through a MediaStreamAudioDestinationNode materialises
 *    that silence as real samples, so both files advance at wall-clock rate
 *    and `t0 + segment.start` stays true.
 *
 * 2. A remote track is `muted` when `ontrack` fires. Starting there records
 *    leading silence of unpredictable length. Wait for unmute.
 *
 * 3. Echo. If the advisor is on speakers and Telegram asked for
 *    echoCancellation:false, the advisor's microphone carries the client's
 *    voice — and the client's sentences get filed as the advisor's words.
 *    That is a fabricated attribution that would pass every gate in this
 *    system, so the constraint is forced below and a similarity filter runs
 *    server-side as a second line of defence.
 */
(function () {
  "use strict";

  /* Injected into every frame and every navigation on this webview, including
     Telegram's auth and redirect pages. */
  if (location.origin !== "https://web.telegram.org") return;
  if (window.__cbCapture) return;
  window.__cbCapture = true;

  var ENDPOINT = "__CB_ENDPOINT__";
  var TOKEN = "__CB_TOKEN__";
  var MAX_MS = parseInt("__CB_MAX_MINUTES__", 10) * 60000;
  var BITRATE = parseInt("__CB_BITRATE__", 10);

  /* Read the markers NOW. The page-load handler in lib.rs strips the query
     with history.replaceState the moment it arms, so anything read later is
     reading a URL this script was supposed to have consumed already. */
  var q = new URLSearchParams(location.search);
  var CLIENT_KEY = q.get("cbkey") || "";

  /* The peer this page is looking at, from the hash. This is the identity the
     renderer actually has — the citation key is a ChadBuddy invention the page
     knows nothing about, and only arrives when ChadBuddy did the navigating. */
  function peerFromUrl() {
    var h = (location.hash || "").replace(/^#/, "");
    /* Tolerant on purpose. The A client writes more than a bare id into the
       hash as you move around — a message anchor after an underscore, a minus
       sign for groups — and an exact /^\d+$/ match silently failed on all of
       them. Take the leading id and ignore the rest. An empty answer is fine:
       the server falls back to whoever is ringing. */
    var m = /^-?\d+/.exec(h);
    return m ? m[0] : "";
  }

  /**
   * Say what just happened, to two places.
   *
   * The dev server is convenient and useless after the fact: it only exists
   * under `bun run dev`, and its output is gone as soon as the terminal
   * scrolls. Convex keeps the line, which is what lets "the recording did not
   * happen" be answered by a query instead of by reasoning about the code —
   * three rounds of this feature were debugged the second way and each shipped
   * a fix for the wrong cause.
   *
   * Never carries transcript text. It records what the script DID, not what
   * anybody said.
   */
  function diag(m) {
    try {
      fetch("http://localhost:4321/__diag?m=" + encodeURIComponent("[capture] " + m), {
        mode: "no-cors",
      });
    } catch (e) {}
    try {
      if (ENDPOINT && TOKEN) {
        fetch(
          ENDPOINT.replace(/\/audio$/, "/diag") +
            "?token=" + encodeURIComponent(TOKEN) +
            "&peer=" + encodeURIComponent(peerFromUrl()) +
            "&m=" + encodeURIComponent(m),
          { mode: "no-cors" },
        );
      }
    } catch (e) {}
  }

  /* Armed on EVERY load of this origin, not only when ChadBuddy navigated with
     a marker. That marker was the bug: a call answered inside the Telegram
     window, or one that arrived while the window was already open, loaded no
     marker and therefore recorded nothing — silently, which is the worst way
     for a recorder to fail. Whether a recording is ALLOWED is decided by the
     server at call-start, below, not by how the page happened to be opened. */
  if (!ENDPOINT || !TOKEN) {
    diag("no endpoint/token baked in - recording disabled");
    return;
  }

  /* The kill switch, and the reason it is worth its handful of lines: this
     script installs hooks into somebody else's calling code. If those hooks
     ever start interfering with the call itself, the advisor needs calling
     back NOW, not after a debugging session. Setting CALL_RECORD=0 makes this
     file a no-op — no getUserMedia patch, no RTCPeerConnection proxy, nothing
     between Telegram and its own audio — while leaving every other setting in
     place. */
  if ("__CB_ENABLED__" === "0") {
    diag("CALL_RECORD=0 - capture disabled, no hooks installed");
    return;
  }

  diag("armed on " + location.hash);

  var ctx = null;
  function audioCtx() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    return ctx;
  }

  /* One recorded side. `t0` is wall-clock at the moment recording actually
     began; every transcript segment offset is added to it server-side, so it
     has to be captured at start() and nowhere else. */
  function Side(name) {
    this.name = name;
    this.chunks = [];
    this.rec = null;
    this.t0 = 0;
    this.dest = null;
    this.srcs = [];
  }

  /**
   * Wire a stream into this side's mixer.
   *
   * EVERY stream, not just the first. Measured on a real call: Telegram calls
   * getUserMedia three times, and an earlier version of this kept only the
   * first — which turned out not to be the one carrying the call. The advisor
   * track recorded pure silence while the client's came through perfectly, and
   * the whole call was discarded for having a dead half.
   *
   * Mixing is the fix and it is safe in both directions: a probe stream that
   * never carries audio contributes silence, and the real one contributes the
   * advisor's voice. Connecting a later source to the same destination also
   * means a recorder that has already started picks it up from that moment,
   * so there is no race between attaching and starting.
   */
  Side.prototype.attach = function (stream) {
    /* EVERYTHING in here is inside the try, including creating the
       AudioContext. This function runs inside the getUserMedia interceptor,
       so anything it throws rejects the promise Telegram is waiting on — and
       a rejected getUserMedia means no microphone, which means the call never
       establishes and the person on the other end cannot get through.
       An earlier version left `new AudioContext()` and
       createMediaStreamDestination() outside the guard. A recorder that can
       break the call it is recording is worse than no recorder. */
    try {
      var c = audioCtx();
      if (!this.dest) this.dest = c.createMediaStreamDestination();
      var src = c.createMediaStreamSource(stream);
      src.connect(this.dest);
      this.srcs.push(src);
      diag(this.name + " attached (" + this.srcs.length + " source(s))");
    } catch (e) {
      diag(this.name + " attach failed (call unaffected): " + e);
    }
  };

  /* Let go of everything. Keeping a source node wired to a live stream — or
     an AudioContext open at all — leaves this document holding an audio
     session after the call is over, and Telegram then answers the next
     incoming call with "busy" on the caller's screen. Our own nodes are the
     only thing released here: the tracks belong to Telegram and stopping them
     would tear down its call, not ours. */
  Side.prototype.release = function () {
    for (var i = 0; i < this.srcs.length; i++) {
      try {
        this.srcs[i].disconnect();
      } catch (e) {}
    }
    try {
      if (this.dest) this.dest.disconnect();
    } catch (e) {}
    this.srcs = [];
    this.dest = null;
  };

  Side.prototype.start = function () {
    if (this.rec || !this.dest) return;
    try {
      this.rec = new MediaRecorder(this.dest.stream, {
        mimeType: "audio/webm;codecs=opus",
        audioBitsPerSecond: BITRATE,
      });
    } catch (e) {
      try {
        this.rec = new MediaRecorder(this.dest.stream);
      } catch (e2) {
        diag(this.name + " MediaRecorder failed: " + e2);
        return;
      }
    }
    var self = this;
    this.rec.ondataavailable = function (ev) {
      if (ev.data && ev.data.size > 0) self.chunks.push(ev.data);
    };
    this.t0 = Date.now();
    this.rec.start(1000);
    diag(this.name + " recording");
  };

  Side.prototype.stop = function () {
    var self = this;
    return new Promise(function (resolve) {
      if (!self.rec || self.rec.state === "inactive") return resolve(null);
      self.rec.onstop = function () {
        resolve(new Blob(self.chunks, { type: "audio/webm" }));
      };
      try {
        self.rec.stop();
      } catch (e) {
        resolve(null);
      }
    });
  };

  var advisor = new Side("advisor");
  var client = new Side("client");
  var startedTs = 0;
  var sent = false;
  var capTimer = null;
  /* Is there actually a call? Set only when the far side proves it exists — a
     remote audio track arriving, or a peer connection reaching "connected".
     The microphone opening does not count; see beginIfReady. */
  var callLive = false;

  /* Kept so finish() can put the originals back. Declared here rather than in
     the patch blocks below so the teardown cannot reference a binding that
     only exists on some code paths. */
  /* Which call the current state belongs to. Anything asynchronous captures
     this and refuses to act if it has moved on. */
  var gen = 0;
  /** This call is over; nothing may start recording on it any more. */
  var ended = false;

  var origGUM = null;
  var RealPC = window.RTCPeerConnection || null;

  /* null = not asked yet, "pending" = asking, true/false = the server's answer.
     Recording never begins on anything but `true`. */
  var allowed = null;

  /**
   * Ask whether this call may be recorded, once per document.
   *
   * Deliberately asked at call-start rather than at page load: the page can be
   * open on a chat for an hour before a call happens, and consent can be
   * revoked in that hour. The answer also carries the citation key, which is
   * the only way this renderer can learn it when ChadBuddy was not the thing
   * that opened the window.
   */
  function askConsent() {
    if (allowed !== null) return;
    var myGen = gen;
    allowed = "pending";
    /* An empty peer is not a failure any more. An incoming call can arrive
       while this window sits on the chat list, and the hash then names nobody
       — but ChadBuddy's bridge already knows exactly who is ringing, because
       Telegram told it. The server resolves that; the page does not have to. */
    var peer = peerFromUrl();
    fetch(
      ENDPOINT.replace(/\/audio$/, "/consent") +
        "?token=" + encodeURIComponent(TOKEN) +
        "&peer=" + encodeURIComponent(peer),
    )
      .then(function (r) {
        return r.ok ? r.json() : { granted: false, reason: "http " + r.status };
      })
      .then(function (a) {
        if (myGen !== gen) return; // a different call owns the state now
        allowed = a && a.granted === true;
        if (a && a.clientKey) CLIENT_KEY = a.clientKey;
        diag("consent for peer " + peer + ": " + (allowed ? "granted" : "no (" + (a && a.reason ? a.reason : "declined") + ")"));
        // The call may already be up by the time this lands — a round trip is
        // a second or two and the answer arrives mid-conversation. Start then.
        if (allowed) beginIfReady();
      })
      .catch(function (e) {
        if (myGen !== gen) return;
        allowed = false;
        diag("consent check FAILED, not recording: " + e);
      });
  }

  /**
   * Put the per-call state back to how it was before the first call.
   *
   * Everything here is per-CALL; the hooks and the config are per-DOCUMENT and
   * deliberately survive. Consent is re-asked rather than remembered, because
   * it can be revoked between two calls in the same sitting and a stale "yes"
   * is the one answer this must never cache.
   */
  function resetForNextCall() {
    /* Bumping the generation is what makes this safe against slow answers.
       A consent check or a recorder callback from the PREVIOUS call can land
       after this point, and without a generation it would write its answer
       into the new call's state — which is how a late "granted" ended up
       starting recorders on a call that had already hung up. */
    gen++;
    advisor = new Side("advisor");
    client = new Side("client");
    startedTs = 0;
    sent = false;
    ended = false;
    allowed = null;
    callLive = false;
    if (capTimer) {
      clearTimeout(capTimer);
      capTimer = null;
    }
  }

  function beginIfReady() {
    /* A hung-up call cannot start recording, however late the permission to do
       so arrives. */
    if (ended) return;
    /* The previous call finished and this is a new one. Re-arming here rather
       than only in finish() means the recorder recovers even when the last
       call ended by a route that never reached finish() at all. */
    if (sent) resetForNextCall();

    /* A microphone is not a call, and this guard is the difference between a
       recorder and a bug that listens to the room.
       Measured: Telegram opened the mic, no peer connection ever formed — no
       ontrack, no connectionstatechange — and the advisor's microphone was
       recorded for FORTY-FIVE MINUTES until the duration cap fired. There was
       no call. Telegram takes the microphone to probe devices, to show a
       preview, and when a call is attempted and never connects, and none of
       those are a conversation anybody consented to have recorded.
       So the far side has to actually be there. `callLive` is set only by a
       remote audio track arriving or a peer connection reaching "connected". */
    if (!callLive) return;

    /* Silence is not consent, including the network's: an unanswered or failed
       check records nothing. The cost of being wrong this way is a missing
       transcript; the cost of the other way is recording someone who said no. */
    if (allowed !== true) {
      askConsent();
      return;
    }
    if (!startedTs) startedTs = Date.now();
    advisor.start();
    client.start();
    if (!capTimer) {
      /* A call left connected must not record forever: the upload has a size
         ceiling, and a recording nobody ended is not evidence of anything. */
      capTimer = setTimeout(function () {
        diag("max duration reached");
        finish("cap");
      }, MAX_MS);
    }
  }

  async function finish(why) {
    if (sent) return;
    ended = true;
    /* Nothing ever started, so there is nothing to upload — but the state still
       has to be re-armed, or a call that ended before recording began would
       leave the next one wired to a spent session. This is the path the
       "it only works once" bug came back through. */
    if (!startedTs) {
      resetForNextCall();
      return;
    }
    sent = true;
    if (capTimer) clearTimeout(capTimer);
    diag("finishing (" + why + ")");

    /* Take a copy of everything the upload needs BEFORE anything is released
       or re-armed.
       This is not defensive tidiness — it is a bug that shipped. Releasing the
       audio early (so the page stops looking busy to Telegram) also re-arms the
       state, which zeroes startedTs and both t0 values. The FormData below then
       read zeros: the callId came out as "call_0_…", durationSec as a raw epoch
       in seconds, and every transcript timestamp anchored to 1970 — far outside
       the 120-day window the agent reads, so the turns were filed and never
       looked at. The recording worked perfectly and Key information never moved.
       Nothing below this line may read the live per-call state. */
    var sideA = advisor;
    var sideC = client;
    var callStart = startedTs;
    var callKey = CLIENT_KEY;

    var a = await sideA.stop();
    var c = await sideC.stop();
    var aT0 = sideA.t0;
    var cT0 = sideC.t0;

    /* Release BEFORE the upload, not after. The upload can take seconds on a
       long call, and every one of those seconds is a second this document
       still looks like an active audio session to Telegram — which is what
       makes the next incoming call bounce with "busy". The blobs are already
       in hand by this point, so nothing is lost by letting go now. */
    sideA.release();
    sideC.release();
    try {
      if (ctx && ctx.state !== "closed") {
        ctx.close();
        ctx = null;
      }
    } catch (e) {}
    /* The hooks STAY. An earlier version put the originals back here, on the
       reasoning that a patched getUserMedia outlived its usefulness once the
       call was captured. That reasoning forgot the window: tgweb is built once
       at startup and never destroyed, so restoring the originals uninstalled
       the recorder from a document that goes on living. The first call of a
       session recorded and every call after it silently did not.
       What gets released is the audio — nodes and context — because THAT is
       what leaves the document looking like a live audio session to Telegram.
       The hooks cost nothing while idle. */
    resetForNextCall();
    diag("released audio, re-armed for the next call");

    /* An empty track is a FAILURE, not an empty conversation. Say so loudly:
       a hook that silently records nothing is indistinguishable from a quiet
       call, and that confusion is exactly what this reports out of. */
    var empty = [];
    if (!a || a.size < 1024) empty.push("advisor");
    if (!c || c.size < 1024) empty.push("client");
    if (empty.length === 2) {
      diag("BOTH tracks empty - nothing uploaded");
      return;
    }
    if (empty.length) diag("EMPTY TRACK: " + empty.join(","));

    var fd = new FormData();
    fd.append("callId", "call_" + callStart + "_" + Math.random().toString(36).slice(2, 8));
    fd.append("clientKey", callKey);
    fd.append("startedTs", String(callStart));
    fd.append("durationSec", String(Math.round((Date.now() - callStart) / 1000)));
    fd.append("advisorT0", String(aT0));
    fd.append("clientT0", String(cT0));
    fd.append("emptyTracks", empty.join(","));
    if (a) fd.append("advisor", a, "advisor.webm");
    if (c) fd.append("client", c, "client.webm");

    /* FormData on purpose: multipart/form-data is a CORS-safelisted content
       type, so this is a simple request with no preflight. A raw Blob would
       carry audio/webm, which is not safelisted, and the fetch would throw.

       Posted the instant the recorders stop. If the SPA navigates — and
       answering or re-dialling is a real navigation — this document dies and
       the audio dies with it. sendBeacon is not a fallback: it caps well
       below one megabyte. */
    try {
      var res = await fetch(ENDPOINT + "?token=" + encodeURIComponent(TOKEN), {
        method: "POST",
        body: fd,
      });
      diag("uploaded: " + res.status);
    } catch (e) {
      diag("UPLOAD FAILED: " + e);
    }
  }

  /* ── the near side: this advisor's microphone ─────────────────────────── */
  var md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    origGUM = md.getUserMedia.bind(md);
    var realGUM = origGUM;
    md.getUserMedia = function (constraints) {
      /* Rule for this whole function: Telegram must end up with exactly the
         stream it would have got if this script did not exist. Every line
         that is ours is guarded, and the real promise is what is returned.

         The constraint rewrite is NOT forced any more. Overriding what a
         caller asked the microphone for can produce OverconstrainedError —
         and a getUserMedia that rejects is a call that never starts. Echo is
         a transcript-quality problem; a failed call is a product that does
         not work. The echo defence that survives is the similarity filter in
         convex/calltalk.ts, which cannot break anything. */
      var c = constraints || {};
      try {
        if (c.audio && typeof c.audio === "object" && c.audio.echoCancellation === undefined) {
          // Only fill in a preference the caller expressed no opinion about.
          c = Object.assign({}, c, {
            audio: Object.assign({}, c.audio, { echoCancellation: true }),
          });
        }
      } catch (e) {
        c = constraints || {};
      }

      try {
        diag("getUserMedia intercepted");
      } catch (e) {}

      return realGUM(c).then(function (stream) {
        try {
          var tracks = stream.getAudioTracks();
          if (tracks.length) {
            advisor.attach(stream);
            if (tracks[0].muted) tracks[0].onunmute = beginIfReady;
            else beginIfReady();
            /* The most reliable end-of-call signal there is. Measured: a real
               call recorded both tracks and then uploaded nothing, because
               finish() hung off connectionstatechange and Telegram tore the
               call down without that ever reaching "closed". Stopping the
               microphone is something it cannot avoid doing. */
            tracks[0].addEventListener("ended", function () {
              finish("mic track ended");
            });
          }
        } catch (e) {
          try {
            diag("advisor hook failed (call unaffected): " + e);
          } catch (e2) {}
        }
        // Returned no matter what happened above.
        return stream;
      });
    };
  }

  /* ── the far side: whoever is on the call ─────────────────────────────── */
  if (RealPC) {
    /* A Proxy on construct, not a wrapper function. Telegram's bundle does
       prototype and instanceof checks, and a plain `function(){}` wrapper
       breaks both — the call then fails in a way that looks nothing like a
       recording bug, which is the worst kind of failure to debug. */
    window.RTCPeerConnection = new Proxy(RealPC, {
      construct: function (Target, args) {
        var pc = new Target(...args);
        /* The peer connection is handed back whatever happens below. If our
           listeners cannot be attached, the recording is lost and the CALL
           still works — never the other way round. */
        try {
          wire(pc);
        } catch (e) {
          try {
            diag("pc hook failed (call unaffected): " + e);
          } catch (e2) {}
        }
        return pc;
      },
    });

    function wire(pc) {
      pc.addEventListener("track", function (ev) {
          if (!ev.track || ev.track.kind !== "audio") return;
          var stream =
            ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
          callLive = true;
          client.attach(stream);
          /* Wait for unmute: a remote track is muted at ontrack, and starting
             here records leading silence of unpredictable length. */
          if (ev.track.muted) ev.track.onunmute = beginIfReady;
          else beginIfReady();
          // The far side going away ends the call as surely as the near side.
          ev.track.addEventListener("ended", function () {
            finish("remote track ended");
          });
        });
        /* A third net. ICE reports the connection dropping in cases where the
           higher-level connectionState does not move, and a call whose audio
           was recorded but never uploaded is the single worst outcome this
           script has — the conversation happened, the advisor believes it was
           captured, and there is nothing to show. */
        pc.addEventListener("iceconnectionstatechange", function () {
          var st = pc.iceConnectionState;
          if (st === "disconnected" || st === "failed" || st === "closed") {
            diag("ice state: " + st);
            finish("ice " + st);
          }
        });
        pc.addEventListener("connectionstatechange", function () {
          var st = pc.connectionState;
          /* The single most useful line in this file. If a call happens and
             this never appears, the call is not running in this document at
             all — answered on a phone, or in the Telegram desktop app — and no
             amount of fixing the recorder will help. */
          diag("pc state: " + st);
          if (st === "connected") {
            callLive = true;
            beginIfReady();
          }
          if (st === "disconnected" || st === "failed" || st === "closed") finish(st);
        });
    }
  }

  /* Last resort. If the document is going away with a recording still open the
     upload is already lost — but this line is how that shows up as a known
     failure rather than a call that mysteriously produced nothing. */
  /* Last resort, and it genuinely is one: the document is being torn down, so
     an async upload will not finish. Worth attempting anyway — a navigation
     inside the SPA sometimes fires this while the page survives — and worth
     logging either way, so a recording lost to a navigation is a line in the
     log rather than a mystery. */
  window.addEventListener("pagehide", function () {
    if (!sent && startedTs) {
      diag("pagehide with recording open - attempting upload");
      finish("pagehide");
    }
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden" && !sent && startedTs) {
      diag("hidden with recording open");
    }
  });
})();
