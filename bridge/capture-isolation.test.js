/**
 * A broken recorder must not break the call.
 *
 * src-tauri/src/capture.js patches `getUserMedia` and `RTCPeerConnection`
 * inside Telegram's own page. The failure mode that matters is not a missing
 * recording — it is the recorder throwing inside the promise Telegram is
 * awaiting: `getUserMedia` rejects, no microphone arrives, the call never
 * establishes, and from the outside it looks like the other person simply
 * cannot get through.
 *
 * That happened. `new AudioContext()` sat outside a try/catch in the
 * interception path, so anything that made the browser refuse an audio context
 * took the call down with it. These tests exist so it cannot happen twice.
 *
 * The file is loaded from disk and the placeholders are substituted exactly as
 * src-tauri/src/lib.rs substitutes them, so this tests what actually ships
 * rather than a copy that can drift.
 */

import { expect, test, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "src", "capture.js");

function build(enabled) {
  return readFileSync(SRC, "utf8")
    .replace(/__CB_ENDPOINT__/g, "https://example.convex.site/call/audio")
    .replace(/__CB_TOKEN__/g, "tok")
    .replace(/__CB_MAX_MINUTES__/g, "45")
    .replace(/__CB_BITRATE__/g, "24000")
    .replace(/__CB_ENABLED__/g, enabled);
}

function fakeTrack() {
  return { kind: "audio", muted: false, addEventListener() {}, stop() {} };
}
function fakeStream(tag) {
  const track = fakeTrack();
  return { tag, getAudioTracks: () => [track], getTracks: () => [track] };
}

/**
 * Load capture.js into a stubbed DOM.
 * @param {{enabled?: string, breakAudio?: boolean}} opts
 */
function load(opts = {}) {
  const enabled = opts.enabled ?? "1";
  const realStream = fakeStream("REAL");
  /** Constraints that reached the browser's real getUserMedia. */
  const seen = [];

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Object,
    Math,
    Date,
    JSON,
    Proxy,
    URLSearchParams,
    encodeURIComponent,
    parseInt,
    Blob: class {
      constructor() {
        // Above the 1024-byte floor capture.js treats as an empty track,
        // or finish() bails before it ever builds the upload.
        this.size = 8192;
      }
    },
    FormData: class {
      constructor() {
        this.fields = {};
        sandbox.__lastForm = this;
      }
      append(k, v) {
        this.fields[k] = v;
      }
    },
    MediaStream: class {
      constructor(t) {
        this.t = t ?? [];
      }
      getAudioTracks() {
        return this.t;
      }
    },
    MediaRecorder: class {
      constructor() {
        this.state = "inactive";
      }
      start() {
        this.state = "recording";
        sandbox.__starts++;
      }
      stop() {
        this.state = "inactive";
        if (this.onstop) this.onstop();
      }
    },
    /* The consent endpoint must answer like the real one, or nothing ever
       records and every recording assertion below is vacuously true. */
    fetch: (u) => {
      const url = String(u);
      if (url.includes("/call/diag")) sandbox.__diag.push(decodeURIComponent((url.split("&m=")[1] || "")));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            String(u).includes("/call/consent")
              ? { granted: true, clientKey: "I" }
              : {},
          ),
      });
    },
    addEventListener() {},
  };
  sandbox.__starts = 0;
  sandbox.__diag = [];
  sandbox.__lastForm = null;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.location = { origin: "https://web.telegram.org", search: "", hash: "#7834659469" };
  sandbox.document = { addEventListener() {}, visibilityState: "visible" };
  sandbox.navigator = {
    mediaDevices: {
      getUserMedia: (c) => {
        seen.push(c);
        return Promise.resolve(realStream);
      },
    },
  };
  sandbox.AudioContext = class {
    constructor() {
      if (opts.breakAudio) throw new Error("AudioContext blocked");
      this.state = "running";
    }
    createMediaStreamDestination() {
      return { stream: fakeStream("DEST"), disconnect() {} };
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    close() {}
  };
  sandbox.RTCPeerConnection = class {
    constructor() {
      this.connectionState = "new";
      this.iceConnectionState = "new";
      this._l = {};
    }
    addEventListener(type, fn) {
      if (opts.breakAudio && type === "track") throw new Error("listener blew up");
      (this._l[type] ??= []).push(fn);
    }
    /** Drive a call: remote audio arrives, connects, then the far end hangs up. */
    _call(remoteTrack) {
      for (const f of this._l.track ?? []) f({ track: remoteTrack, streams: [] });
      this.connectionState = "connected";
      for (const f of this._l.connectionstatechange ?? []) f();
    }
    _hangup() {
      this.connectionState = "closed";
      for (const f of this._l.connectionstatechange ?? []) f();
    }
  };

  const OriginalPC = sandbox.RTCPeerConnection;
  vm.createContext(sandbox);
  vm.runInContext(build(enabled), sandbox);
  return { sandbox, realStream, OriginalPC, seen };
}

describe("capture.js never breaks the call", () => {
  test("hands back the real stream when everything works", async () => {
    const { sandbox, realStream } = load();
    expect(await sandbox.navigator.mediaDevices.getUserMedia({ audio: true })).toBe(realStream);
  });

  test("AudioContext failing does NOT reject getUserMedia", async () => {
    // The exact regression: a throw here used to leave Telegram with no mic.
    const { sandbox, realStream } = load({ breakAudio: true });
    const got = await sandbox.navigator.mediaDevices.getUserMedia({ audio: true });
    expect(got).toBe(realStream);
  });

  test("a throwing track listener does NOT break RTCPeerConnection", () => {
    const { sandbox } = load({ breakAudio: true });
    expect(() => new sandbox.RTCPeerConnection()).not.toThrow();
  });

  test("an explicit echoCancellation choice is passed through untouched", async () => {
    // Overriding what the caller asked for can raise OverconstrainedError,
    // and an OverconstrainedError is a call that never starts.
    const { sandbox, seen } = load();
    await sandbox.navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false } });
    expect(seen.at(-1).audio.echoCancellation).toBe(false);
  });

  test("echoCancellation is only filled in when the caller expressed no opinion", async () => {
    const { sandbox, seen } = load();
    await sandbox.navigator.mediaDevices.getUserMedia({ audio: { sampleRate: 48000 } });
    expect(seen.at(-1).audio.echoCancellation).toBe(true);
    expect(seen.at(-1).audio.sampleRate).toBe(48000);
  });

  test("a SECOND call in the same document still records", async () => {
    /* The tgweb window is built once and never destroyed, so two calls share
       one document. finish() used to restore the original getUserMedia and
       RTCPeerConnection, which uninstalled the recorder — the first call of a
       session recorded and every one after it silently did not. */
    const { sandbox } = load();
    const patchedGUM = sandbox.navigator.mediaDevices.getUserMedia;
    const patchedPC = sandbox.RTCPeerConnection;

    /* Consent is a round trip, so a real call is connected for a while before
       recording begins. Waiting for that rather than hanging up immediately is
       what makes this a test of the second call and not of a race. */
    const untilRecording = async (from) => {
      for (let i = 0; i < 50 && sandbox.__starts <= from; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
    };

    // ── call 1 ──
    await sandbox.navigator.mediaDevices.getUserMedia({ audio: true });
    const pc1 = new sandbox.RTCPeerConnection();
    pc1._call(fakeTrack());
    await untilRecording(0);
    const afterFirst = sandbox.__starts;
    if (afterFirst === 0) console.log("DIAG call1: " + sandbox.__diag.join(" | "));
    expect(afterFirst).toBeGreaterThan(0);
    pc1._hangup();
    await new Promise((r) => setTimeout(r, 40));

    // the hooks must still be ours after the first call ends
    expect(sandbox.navigator.mediaDevices.getUserMedia).toBe(patchedGUM);
    expect(sandbox.RTCPeerConnection).toBe(patchedPC);

    // ── call 2: must actually START RECORDING again ──
    await sandbox.navigator.mediaDevices.getUserMedia({ audio: true });
    const pc2 = new sandbox.RTCPeerConnection();
    pc2._call(fakeTrack());
    await untilRecording(afterFirst);
    if (sandbox.__starts <= afterFirst) console.log("DIAG call2: " + sandbox.__diag.join(" | "));
    expect(sandbox.__starts).toBeGreaterThan(afterFirst);
  });

  test("the upload carries the real call timestamps, not zeros", async () => {
    /* Releasing the audio early also re-arms the state, which zeroes startedTs
       and both t0 values. The FormData used to be built AFTER that, so every
       upload said callId "call_0_…", a durationSec that was really an epoch in
       seconds, and t0s of 0 — anchoring the whole transcript to 1970, outside
       the 120-day window the agent reads. Capture worked; Key information never
       moved. */
    const { sandbox } = load();
    const before = Date.now();

    await sandbox.navigator.mediaDevices.getUserMedia({ audio: true });
    const pc = new sandbox.RTCPeerConnection();
    pc._call(fakeTrack());
    for (let i = 0; i < 50 && sandbox.__starts === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(sandbox.__starts).toBeGreaterThan(0);
    pc._hangup();
    for (let i = 0; i < 60 && !sandbox.__lastForm; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const f = sandbox.__lastForm;
    expect(f).not.toBeNull();
    expect(Number(f.fields.startedTs)).toBeGreaterThanOrEqual(before);
    expect(String(f.fields.callId)).not.toContain("call_0_");
    expect(Number(f.fields.advisorT0)).toBeGreaterThanOrEqual(before);
    // a short test call is seconds, never an epoch
    expect(Number(f.fields.durationSec)).toBeLessThan(600);
  });

  test("opening the microphone with NO call records nothing", async () => {
    /* Measured on a real session: Telegram opened the mic, no peer connection
       ever formed, and the advisor's microphone was recorded for 45 minutes
       until the duration cap fired. There was no call. Telegram takes the mic
       to probe devices, to preview, and when a call is attempted and never
       connects — none of which anybody consented to have recorded. */
    const { sandbox } = load();
    await sandbox.navigator.mediaDevices.getUserMedia({ audio: true });
    await new Promise((r) => setTimeout(r, 60));
    expect(sandbox.__starts).toBe(0);
  });

  test("a connected call DOES record", async () => {
    // The other half of the guard: proving it has not simply been switched off.
    const { sandbox } = load();
    await sandbox.navigator.mediaDevices.getUserMedia({ audio: true });
    const pc = new sandbox.RTCPeerConnection();
    pc._call(fakeTrack());
    for (let i = 0; i < 60 && sandbox.__starts === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(sandbox.__starts).toBeGreaterThan(0);
  });

  test("CALL_RECORD=0 installs no hooks at all", async () => {
    const { sandbox, realStream, OriginalPC } = load({ enabled: "0" });
    expect(sandbox.RTCPeerConnection).toBe(OriginalPC);
    expect(await sandbox.navigator.mediaDevices.getUserMedia({ audio: true })).toBe(realStream);
  });
});
