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

function fakeStream(tag) {
  const track = { kind: "audio", muted: false, addEventListener() {}, stop() {} };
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
        this.size = 100;
      }
    },
    FormData: class {
      append() {}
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
      }
      stop() {}
    },
    fetch: () => Promise.resolve({ ok: true, status: 204, json: () => Promise.resolve({}) }),
    addEventListener() {},
  };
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
    }
    addEventListener(type) {
      if (opts.breakAudio && type === "track") throw new Error("listener blew up");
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

  test("CALL_RECORD=0 installs no hooks at all", async () => {
    const { sandbox, realStream, OriginalPC } = load({ enabled: "0" });
    expect(sandbox.RTCPeerConnection).toBe(OriginalPC);
    expect(await sandbox.navigator.mediaDevices.getUserMedia({ audio: true })).toBe(realStream);
  });
});
