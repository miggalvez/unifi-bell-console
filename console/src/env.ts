import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// Next.js loads .env itself; the worker (plain tsx) does not — load with
// existing-env-wins semantics so both processes see the same values.
function loadDotEnv(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    const key = t.slice(0, i).trim();
    const value = t.slice(i + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

export const projectRoot = process.cwd();
loadDotEnv(resolve(projectRoot, ".env"));

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name} — see .env.example`);
  return v;
}

export const env = {
  get protectHost() {
    return required("PROTECT_HOST");
  },
  get protectApiKey() {
    return required("PROTECT_API_KEY");
  },
  get protectUsername() {
    return process.env.PROTECT_USERNAME ?? "";
  },
  get protectPassword() {
    return process.env.PROTECT_PASSWORD ?? "";
  },
  get protectTlsVerify() {
    return process.env.PROTECT_TLS_VERIFY === "true";
  },
  get protectConsoleId() {
    return process.env.PROTECT_CONSOLE_ID ?? "";
  },
  get dbPath() {
    return process.env.DB_PATH ?? resolve(projectRoot, "data", "bell.db");
  },
  get schoolTz() {
    return process.env.SCHOOL_TZ ?? "America/Chicago";
  },
  get secureCookies() {
    return process.env.SECURE_COOKIES === "true";
  },
  /**
   * Send recorded audio straight to each speaker instead of relaying it
   * through Protect. Opt-in: it only works when this machine is on the
   * speakers' own network, and nothing reports back if it is not.
   */
  get talkbackDirect() {
    return process.env.PROTECT_TALKBACK_DIRECT === "true";
  },
  /**
   * The same, for repeating alerts and drill sounds. Its own switch because
   * those are the emergency path: turn it on only after hearing a full drill
   * play this way.
   */
  get talkbackDirectLoops() {
    return process.env.PROTECT_TALKBACK_DIRECT_LOOPS === "true";
  },
  /**
   * Send recorded audio over the console's WebRTC data channel instead of
   * Protect's relay, so Protect's five-minute pause cannot interrupt it. The
   * console stays the sender, so unlike direct audio it works with Protect
   * 7.4. Opt-in; a delivery that cannot get the channel uses the relay.
   */
  get talkbackRtc() {
    return process.env.PROTECT_TALKBACK_RTC === "true";
  },
  /**
   * The same, for repeating alerts and drill sounds. Its own switch because
   * those are the emergency path: turn it on only after hearing a full drill
   * play this way.
   */
  get talkbackRtcLoops() {
    return process.env.PROTECT_TALKBACK_RTC_LOOPS === "true";
  },
  get rtcPriority(): boolean {
    return this.talkbackRtc || this.talkbackRtcLoops;
  },
  /**
   * Ring ordinary bells from the copy of the sound each speaker keeps in its
   * own storage, instead of streaming it. Opt-in, and only used while Protect
   * and the speakers run the versions named in storedPlaybackTested.
   */
  get storedPlayback() {
    return process.env.PROTECT_STORED_PLAYBACK === "true";
  },
  /**
   * "<Protect version>/<speaker firmware>" that stored playback was last heard
   * working on, e.g. "7.4.114/1.0.8". Anything else running means bells go
   * back to streaming until someone listens again and updates this.
   */
  get storedPlaybackTested() {
    return (process.env.PROTECT_STORED_PLAYBACK_TESTED ?? "").trim();
  },
  get ffmpegPath() {
    return process.env.FFMPEG_PATH ?? "ffmpeg";
  },
  get ffprobePath() {
    return process.env.FFPROBE_PATH ?? "ffprobe";
  },
};
