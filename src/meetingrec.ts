/**
 * Recording a meeting, from ChadBuddy's own page.
 *
 * The sibling of src-tauri/src/capture.js, and a different problem. That file
 * is injected into somebody else's page and hooks their WebRTC; this one runs
 * in our own window and simply asks for the audio. The hard parts it inherits
 * are the ones that were learned the expensive way on the call feature, and
 * each is written down where it applies rather than assumed:
 *
 *   · recorders hang off an AudioContext destination node, never a raw track.
 *     A MediaRecorder fed a live track records nothing during silence, so the
 *     file comes out SHORTER than wall-clock by a variable amount and every
 *     timestamp derived from it drifts.
 *
 *   · the per-call state is SNAPSHOT before anything is released. Releasing
 *     early is right — it stops the page holding an audio session — and it
 *     also zeroes the values the upload needs, which once anchored a whole
 *     transcript to 1970.
 *
 *   · nothing records without a far side and a consent row. The microphone
 *     opening is not a meeting.
 *
 * ── two tracks ────────────────────────────────────────────────────────────
 * `mic` is the advisor. `room` is everyone else: the system audio the OS share
 * picker hands over, which carries the other side of a Zoom or Teams call. In
 * a physical room there is no second stream and the mic carries everybody —
 * that is a real limit and the summary says so rather than pretending the
 * attribution is firmer than it is.
 */

import { markMeetingSummarySent } from "./live.ts";

declare const __CONVEX_SITE_URL__: string;
declare const __CALL_INGEST_TOKEN__: string;

const SITE = typeof __CONVEX_SITE_URL__ === "string" ? __CONVEX_SITE_URL__ : "";
const TOKEN = typeof __CALL_INGEST_TOKEN__ === "string" ? __CALL_INGEST_TOKEN__ : "";

/** Matches CALL_MAX_MINUTES on the capture side: a meeting left running is
 *  not evidence of anything, and the upload has a size ceiling. */
const MAX_MS = 90 * 60_000;
const BITRATE = 24_000;

export interface MeetingState {
  /** Null when nothing is recording. */
  live: null | {
    meetingId: string;
    clientKey: string;
    title: string;
    startedTs: number;
    tracks: string[];
  };
  /** Set when the last attempt failed, so the page can say why. */
  error: string | null;
  /** True while the upload is in flight. */
  uploading: boolean;
}

export let meeting: MeetingState = { live: null, error: null, uploading: false };

/** The page re-renders from this; main.ts hands in its own render. */
let onChange: () => void = () => undefined;
export function onMeetingChange(fn: () => void): void {
  onChange = fn;
}
function changed(): void {
  onChange();
}

/* ── one recorded source ──────────────────────────────────────────────── */

interface Side {
  name: string;
  chunks: Blob[];
  rec: MediaRecorder | null;
  t0: number;
  ctx: AudioContext | null;
  dest: MediaStreamAudioDestinationNode | null;
  stream: MediaStream | null;
}

function side(name: string): Side {
  return { name, chunks: [], rec: null, t0: 0, ctx: null, dest: null, stream: null };
}

/**
 * Wire a stream into its own mixer and start recording it.
 *
 * Everything is inside the try. A recorder that throws here would take the
 * whole start with it, and a meeting that silently fails to record is the
 * failure this feature exists to avoid.
 */
function start(s: Side, stream: MediaStream): boolean {
  try {
    s.stream = stream;
    const ctx = new AudioContext();
    s.ctx = ctx;
    s.dest = ctx.createMediaStreamDestination();
    ctx.createMediaStreamSource(stream).connect(s.dest);

    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(s.dest.stream, {
        mimeType: "audio/webm;codecs=opus",
        audioBitsPerSecond: BITRATE,
      });
    } catch {
      rec = new MediaRecorder(s.dest.stream);
    }
    rec.ondataavailable = (ev): void => {
      if (ev.data && ev.data.size > 0) s.chunks.push(ev.data);
    };
    s.rec = rec;
    s.t0 = Date.now();
    rec.start(1000);
    return true;
  } catch (err) {
    console.error(`[meeting] ${s.name} failed to start:`, err);
    return false;
  }
}

function stop(s: Side): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (!s.rec || s.rec.state === "inactive") return resolve(null);
    s.rec.onstop = (): void => resolve(new Blob(s.chunks, { type: "audio/webm" }));
    try {
      s.rec.stop();
    } catch {
      resolve(null);
    }
  });
}

/** Let go of the microphone and the share. Done the moment the blobs are in
 *  hand, so the OS recording indicator goes out when recording stops rather
 *  than when the upload finishes. */
function release(s: Side): void {
  try {
    s.stream?.getTracks().forEach((t) => t.stop());
  } catch {
    /* already gone */
  }
  try {
    if (s.ctx && s.ctx.state !== "closed") void s.ctx.close();
  } catch {
    /* already closed */
  }
  s.stream = null;
  s.ctx = null;
  s.dest = null;
}

let mic = side("mic");
let room = side("room");
let capTimer = 0;

/* ── public surface ───────────────────────────────────────────────────── */

/**
 * Begin recording a meeting.
 *
 * The share picker is deliberately asked for SECOND. A browser only grants
 * getDisplayMedia from a user gesture, and putting the microphone prompt first
 * means the one that can fail silently is answered while the click is still
 * warm. If the share is declined the meeting still records the microphone —
 * an in-person meeting has no second stream anyway, and refusing to start
 * would be the wrong answer to "I just wanted my own notes".
 */
/**
 * Should a meeting also capture what the speakers are playing?
 *
 * Off by default, and that default is the whole point. A native app taps
 * system audio through the OS and never asks; a web page has only
 * getDisplayMedia, which ALWAYS raises a "choose what to share" dialog. In an
 * in-person meeting there is no screen to share and nothing to pick, so that
 * dialog is pure friction in front of the commonest case.
 *
 * So the microphone alone is the default — in a room it hears everybody — and
 * computer audio is a deliberate choice made once, for the case that actually
 * needs it: a video call, where the other side arrives through the speakers
 * and the microphone cannot reach them.
 */
export let captureRoom = false;
export function setCaptureRoom(on: boolean): void {
  captureRoom = on;
  changed();
}

export async function startMeeting(
  clientKey: string,
  title: string,
  wantRoom = captureRoom,
): Promise<boolean> {
  if (meeting.live) return false;
  meeting.error = null;

  if (SITE === "" || TOKEN === "") {
    meeting.error = "Recording is not configured — CALL_INGEST_TOKEN is unset.";
    changed();
    return false;
  }

  mic = side("mic");
  room = side("room");

  let micStream: MediaStream;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    /* On Windows this is where an unanswered WebView2 permission used to land:
       no prompt, no error the user ever saw. The shell now answers it for this
       origin — see hook_media_permission in src-tauri/src/lib.rs — so a
       rejection here is a real refusal worth reporting. */
    meeting.error = `No microphone: ${err instanceof Error ? err.message : String(err)}`;
    changed();
    return false;
  }

  const tracks: string[] = [];
  if (start(mic, micStream)) tracks.push("mic");
  else {
    meeting.error = "The microphone opened but could not be recorded.";
    release(mic);
    changed();
    return false;
  }

  if (wantRoom) {
    /* Only reached when the advisor asked for it. getDisplayMedia is the only
       way a page can hear the speakers, and it cannot be made silent — the
       picker is the browser's, not ours. Native system-audio capture would
       remove it entirely and belongs in the Rust shell; see the note in
       docs/call-notes.md. */
    try {
      const shared = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true,
      });
      /* The video track is taken only because a share cannot be requested
         without one. It is stopped immediately: this records a meeting, not a
         screen, and holding a video capture nobody asked for would be the
         wrong thing to leave running. */
      shared.getVideoTracks().forEach((t) => t.stop());
      if (shared.getAudioTracks().length === 0) {
        meeting.error = 'Share audio was not ticked — recording your side only.';
      } else if (start(room, new MediaStream(shared.getAudioTracks()))) {
        tracks.push("room");
      }
    } catch {
      meeting.error = "Computer audio declined — recording your side only.";
    }
  }

  meeting.live = {
    meetingId: `meet_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    clientKey,
    title,
    startedTs: Date.now(),
    tracks,
  };

  window.clearTimeout(capTimer);
  capTimer = window.setTimeout(() => void stopMeeting(), MAX_MS);

  changed();
  return true;
}

/**
 * End the meeting and upload it.
 *
 * Everything the upload needs is copied out BEFORE anything is released or
 * reset. On the call feature this exact ordering was wrong once: releasing
 * early also cleared the timestamps, the upload went out with zeros, and every
 * transcript landed in 1970 — outside the window the agent reads, so the turns
 * were filed and nothing ever looked at them.
 */
export async function stopMeeting(notes = ""): Promise<void> {
  const live = meeting.live;
  if (!live) return;
  window.clearTimeout(capTimer);

  const started = live.startedTs;
  const id = live.meetingId;
  const key = live.clientKey;
  const title = live.title;

  meeting.live = null;
  meeting.uploading = true;
  changed();

  const micBlob = await stop(mic);
  const roomBlob = await stop(room);
  const micT0 = mic.t0;
  const roomT0 = room.t0;

  release(mic);
  release(room);

  const fd = new FormData();
  fd.append("meetingId", id);
  fd.append("clientKey", key);
  fd.append("title", title);
  fd.append("startedTs", String(started));
  fd.append("durationSec", String(Math.round((Date.now() - started) / 1000)));
  fd.append("micT0", String(micT0));
  /* The adviser's own notes ride along with the audio. They are the skeleton
     the write-up fills in — without them the model would invent its own
     structure and quietly discard what the human thought was worth writing
     down, which is the opposite of the point. */
  if (notes.trim() !== "") fd.append("notes", notes);
  fd.append("roomT0", String(roomT0));
  if (micBlob && micBlob.size > 1024) fd.append("mic", micBlob, "mic.webm");
  if (roomBlob && roomBlob.size > 1024) fd.append("room", roomBlob, "room.webm");

  try {
    const res = await fetch(`${SITE}/meeting/audio?token=${encodeURIComponent(TOKEN)}`, {
      method: "POST",
      body: fd,
    });
    meeting.error = res.ok
      ? null
      : res.status === 403
        ? "Refused: no recording consent on file for this client."
        : `Upload failed (${res.status}).`;
  } catch (err) {
    meeting.error = `Upload failed: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    meeting.uploading = false;
    changed();
  }
}

/** How long the live meeting has been running, for the page's timer. */
export function elapsedText(now = Date.now()): string {
  if (!meeting.live) return "";
  const s = Math.max(0, Math.round((now - meeting.live.startedTs) / 1000));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Record that the advisor sent a summary. The outbox does the sending; this
 *  only writes down that a human approved it. */
export async function markSummarySent(meetingId: string): Promise<void> {
  await markMeetingSummarySent(meetingId);
}
