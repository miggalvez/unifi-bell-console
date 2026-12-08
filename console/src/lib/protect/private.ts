/**
 * Client for the private (undocumented) UniFi Protect API — ported from
 * phase0/src/private.ts. Local console admin login (cookie + CSRF rotation,
 * 401 re-login), bootstrap, and dynamic TTS via the Test-Alarm dry run
 * (PLAY_TEXT_ON_SPEAKER). Technique from pueblokc/protect-soundboard (MIT).
 *
 * Undocumented: may break on any Protect update — which is why the health
 * watcher flags TTS for re-validation whenever the Protect version changes.
 */
import { randomUUID } from "node:crypto";
import { fetch, FormData, type Response } from "undici";
import { env } from "@/env";
import { dispatcher } from "./http";

/**
 * How long a stored-play command may wait for its answer. Protect holds a
 * command behind a speaker that is still releasing a talkback session (about
 * 5s) and then gives the speaker 5s to answer, so a real answer can take ten.
 */
export const STORED_PLAY_TIMEOUT_MS = 12_000;

/** A sound file held by Protect that speakers can be told to download. */
export interface RingtoneFile {
  /** Also the file's name on the console: "<uuid>.mp3" (or ".ogg"). */
  id: string;
  name?: string;
  /** The uploaded file's own name, without its extension. */
  originalName?: string;
  size?: number;
  [key: string]: unknown;
}

export interface PrivateSpeaker {
  id: string;
  mac: string;
  name?: string;
  state?: string;
  type?: string;
  marketName?: string;
  firmwareVersion?: string;
  /** The speaker's LAN address, as last reported to Protect. */
  host?: string;
  volume?: number;
  featureFlags?: Record<string, unknown>;
  talkbackSettings?: Record<string, unknown>;
  audioList?: unknown;
  [key: string]: unknown;
}

export interface PrivateFob {
  id: string;
  mac: string;
  name?: string;
  state?: string;
  firmwareVersion?: string;
  lastSeen?: number;
  /** Fitted faceplate: 'securityActions' | 'positionHint' (numbered). */
  buttonLabels?: string;
  wirelessConnectionState?: {
    batteryStatus?: { percentage?: number; isLow?: boolean };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface Bootstrap {
  speakers?: PrivateSpeaker[];
  fobs?: PrivateFob[];
  nvr?: { version?: string; firmwareVersion?: string; marketName?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** One entry from the Alarm Manager's live scope catalogue (all-buttons). */
export interface FobButtonScope {
  value: string; // "<MAC>" or "<MAC>:button=<key>"
  label: string;
  group?: string;
  metadata?: unknown;
}

/** A v2 alarm as listed — id/title plus the raw read model for drift checks. */
export interface NvrAlarmSummary {
  id: string;
  title: string;
  raw: Record<string, unknown>;
}

export interface AlarmCreateSpec {
  title: string;
  pressType: "press" | "longPress" | "doublePress";
  /** "<FOBMAC>:button=<key>" (or bare MAC for any-button). */
  scopeValue: string;
  webhook: { url: string; token: string };
}

export class PrivateSession {
  private cookie: string | null = null;
  private csrf: string | null = null;

  constructor(
    private readonly username: string,
    private readonly password: string,
  ) {}

  private base(): string {
    return `https://${env.protectHost}`;
  }

  private loginInFlight: Promise<void> | null = null;

  /**
   * One sign-in at a time, shared by everyone who asks while it is under way.
   * A bell fans out to one talkback socket per speaker, and when the session
   * was cold or expired each socket used to sign in for itself: the console
   * answers those one after another (measured 2026-11-18: sockets created
   * 0.1–0.5s apart, 0.9s from first to last), so the speakers started that
   * far apart too — and four sign-ins at once leans on its login rate limit.
   */
  login(): Promise<void> {
    this.loginInFlight ??= this.signIn().finally(() => {
      this.loginInFlight = null;
    });
    return this.loginInFlight;
  }

  private async signIn(): Promise<void> {
    const res = await fetch(`${this.base()}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ username: this.username, password: this.password }),
      dispatcher,
    });
    if (res.status !== 200) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `Console login failed: HTTP ${res.status} ${text.slice(0, 200)} — ` +
          `PROTECT_USERNAME/PROTECT_PASSWORD must be a LOCAL console admin.`,
      );
    }
    const setCookies = res.headers.getSetCookie();
    if (setCookies.length > 0) {
      this.cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
    }
    this.captureCsrf(res);
    await res.text().catch(() => "");
  }

  private captureCsrf(res: Response): void {
    const token = res.headers.get("x-updated-csrf-token") ?? res.headers.get("x-csrf-token");
    if (token) this.csrf = token;
  }

  async request(method: string, path: string, body?: unknown, retried = false): Promise<{ res: Response; ms: number }> {
    return this.exchange(method, path, { body }, retried);
  }

  /**
   * request(), plus the two things a few calls need: a file upload instead of
   * a JSON body, and a limit on how long to wait. A 401 is answered by the
   * console's own front door before Protect sees the request, so signing in
   * again and repeating it cannot make anything happen twice.
   */
  private async exchange(
    method: string,
    path: string,
    opts: { body?: unknown; form?: FormData; timeoutMs?: number; signal?: AbortSignal },
    retried = false,
  ): Promise<{ res: Response; ms: number }> {
    opts.signal?.throwIfAborted();
    if (!this.cookie) await this.login();
    opts.signal?.throwIfAborted();
    const headers: Record<string, string> = { Accept: "application/json" };
    const cookieUsed = this.cookie;
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.csrf) headers["X-CSRF-Token"] = this.csrf;
    // A form sets its own multipart Content-Type, boundary included.
    if (!opts.form && opts.body !== undefined) headers["Content-Type"] = "application/json";
    const t0 = performance.now();
    const res = await fetch(`${this.base()}${path}`, {
      method,
      headers,
      body: opts.form ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
      dispatcher,
      // `signal` is one limit for the whole call, a repeat after signing in
      // again included; `timeoutMs` is a limit per attempt.
      ...(opts.signal
        ? { signal: opts.signal }
        : opts.timeoutMs
          ? { signal: AbortSignal.timeout(opts.timeoutMs) }
          : {}),
    });
    const ms = performance.now() - t0;
    this.captureCsrf(res);
    if (res.status === 401 && !retried) {
      await res.text().catch(() => "");
      this.invalidate(cookieUsed ?? undefined);
      return this.exchange(method, path, opts, true);
    }
    return { res, ms };
  }

  /** Close the Protect-side speaker sink after a WebRTC data channel ends. */
  async stopSpeakerStream(id: string, signal: AbortSignal): Promise<void> {
    // Login can be shared with other callers. Bound our wait without cancelling
    // their login. The same signal prevents sending a stale POST after timeout.
    signal.throwIfAborted();
    const expired = Promise.withResolvers<never>();
    const onAbort = () => expired.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const send = async () => {
        const { res } = await this.exchange("POST",
          `/proxy/protect/api/speakers/${encodeURIComponent(id)}/stop-stream`, { signal });
        await res.text();
        if (!res.ok) throw new Error(`Protect stop-stream returned HTTP ${res.status}`);
      };
      await Promise.race([send(), expired.promise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** For non-fetch consumers (the talkback WebSocket). */
  async authHeaders(): Promise<{ cookie: string; csrf: string | null }> {
    if (!this.cookie) await this.login();
    return { cookie: this.cookie ?? "", csrf: this.csrf };
  }

  /**
   * Drops the cached session so the next call logs in fresh. The WebSocket
   * handshake needs this for the same reason request() clears the cookie on a
   * 401: Protect expires sessions, and a stale cookie otherwise fails every
   * talkback attempt until some HTTP call happens to refresh the login.
   *
   * Pass the cookie that was refused. Several sockets learn about the same
   * expiry moments apart, and the later ones must not throw away the fresh
   * session the first one just signed in for.
   */
  invalidate(refused?: string): void {
    if (refused !== undefined && this.cookie !== refused) return;
    this.cookie = null;
    this.csrf = null;
  }

  async bootstrap(): Promise<Bootstrap> {
    const { res } = await this.request("GET", "/proxy/protect/api/bootstrap");
    if (res.status !== 200) {
      throw new Error(`GET /proxy/protect/api/bootstrap -> HTTP ${res.status}`);
    }
    return (await res.json()) as Bootstrap;
  }

  /**
   * Speak text on the speakers identified by MAC, via a Test-Alarm dry run.
   * 'combined' (all MACs in one action) is the phase0-proven mode.
   *
   * Protect 7.3 refuses the legacy dry run outright once the UniFi OS v2
   * Alarm Manager is on (observed 7.3.70, 2026-11-02), so the first such
   * refusal moves this session to the v2 dry run for good. Consoles that never
   * send it stay on the legacy path they were validated on.
   */
  async speak(
    text: string,
    macs: string[],
    tone = "welcome",
  ): Promise<{ status: number; ms: number; detail?: string }> {
    if (!this.legacyTtsRefused) {
      const r = await this.speakLegacy(text, macs, tone);
      if (r.status !== 400 || !/global alarm manager is enabled/i.test(r.detail ?? "")) return r;
      this.legacyTtsRefused = true;
    }
    return this.speakV2(text, macs, tone);
  }

  private legacyTtsRefused = false;

  private async speakLegacy(
    text: string,
    macs: string[],
    tone: string,
  ): Promise<{ status: number; ms: number; detail?: string }> {
    const body = {
      name: "_bell_console",
      enable: true,
      sources: [],
      conditions: [{ condition: { type: "is", source: "webhook", value: randomUUID() } }],
      historyConditions: [],
      schedules: [],
      actions: [
        {
          type: "PLAY_TEXT_ON_SPEAKER",
          order: -1,
          metadata: {
            text,
            tone,
            type: "custom",
            sources: macs.map((mac) => ({ type: "include", device: mac })),
          },
        },
      ],
      cooldown: { enable: false, timeout: 0 },
    };
    const { res, ms } = await this.request("POST", "/proxy/protect/api/automations/run", body);
    // Keep the body on failure: a bare "HTTP 400" tells nobody that the tone
    // was the problem.
    const detail = res.status === 200 ? "" : (await res.text().catch(() => "")).slice(0, 300);
    return { status: res.status, ms, detail };
  }

  /**
   * The v2 Alarm Manager's own "Test Alarm" (POST …/test, 204 on success):
   * same body as createAlarm, but it runs the actions once and saves nothing.
   * The webhook trigger is a placeholder the validator insists on. `tone` is
   * not in customMessage's schema, which allows extra fields — it is passed
   * through in case the speaker honours it, as the legacy action did.
   */
  private async speakV2(
    text: string,
    macs: string[],
    tone: string,
  ): Promise<{ status: number; ms: number; detail?: string }> {
    const body = {
      title: "_bell_console",
      triggers_data: [
        [{ id: "protect:webhook.webhook", precondition_config: null, data: { webhook: randomUUID() } }],
      ],
      actions_data: [
        // Sound actions select speakers through data.sources. An explicit
        // empty target_ids suppresses playback while still returning 204.
        [{ id: "protect:sound.customMessage", data: { sources: macs, text, tone } }],
      ],
      scope: null,
      suppression: null,
      restriction: null,
    };
    const { res, ms } = await this.request("POST", "/api/v2/alarms/protect/test", body);
    const ok = res.status >= 200 && res.status < 300;
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    return { status: res.status, ms, detail: ok ? "" : detail };
  }

  // ---------------------------------------------------------------------------
  // Sounds stored on the speakers (Protect 7.4). Protect keeps a small library
  // of sound files; a speaker downloads the ones on its `audioList` and can be
  // told to play one from its own storage. Contract read from Protect 7.4.114's
  // server code and verified by ear on speaker firmware 1.0.8, 2026-12-07.
  // ---------------------------------------------------------------------------

  /** Every speaker with the fields the official API leaves out (audioList, firmware). */
  async listPrivateSpeakers(): Promise<PrivateSpeaker[]> {
    return this.requireJson<PrivateSpeaker[]>("GET", "/proxy/protect/api/speakers");
  }

  async listRingtones(): Promise<RingtoneFile[]> {
    return this.requireJson<RingtoneFile[]>("GET", "/proxy/protect/api/files/ringtones");
  }

  /**
   * Adds an MP3 (1 MB at most) to Protect's sound library. Protect answers
   * with every file it made from the upload: the MP3 the speakers use, and a
   * transcoded twin for doorbells.
   */
  async uploadRingtone(mp3: Buffer, fileName: string): Promise<RingtoneFile[]> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(mp3)], { type: "audio/mpeg" }), fileName);
    const path = "/proxy/protect/api/files/ringtones?supportedBy=speaker";
    const { res } = await this.exchange("POST", path, { form, timeoutMs: 30_000 });
    if (res.status < 200 || res.status >= 300) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`POST ${path} -> HTTP ${res.status}${text ? ` ${text}` : ""}`);
    }
    return (await res.json()) as RingtoneFile[];
  }

  /**
   * Protect also takes a deleted sound off every speaker's list. 404 = already
   * gone. `withinMs` limits the whole call for a caller working to a deadline.
   */
  async deleteRingtone(id: string, withinMs?: number): Promise<void> {
    const path = `/proxy/protect/api/files/ringtones/${encodeURIComponent(id)}`;
    const { res } = await this.exchange("DELETE", path, { signal: withinMs ? AbortSignal.timeout(withinMs) : undefined });
    const text = (await res.text().catch(() => "")).slice(0, 300);
    if (res.status === 404) return;
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`DELETE ${path} -> HTTP ${res.status}${text ? ` ${text}` : ""}`);
    }
  }

  /**
   * Replaces the list of sounds a speaker keeps in its own storage; the
   * speaker downloads what is new. Returns the list Protect now holds.
   * `withinMs` limits the whole call for a caller working to a deadline.
   */
  async setSpeakerAudioList(speakerId: string, audioList: string[], withinMs?: number): Promise<string[]> {
    const path = `/proxy/protect/api/speakers/${encodeURIComponent(speakerId)}`;
    const { res } = await this.exchange("PATCH", path, {
      body: { audioList },
      signal: withinMs ? AbortSignal.timeout(withinMs) : undefined,
    });
    if (res.status < 200 || res.status >= 300) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`PATCH ${path} -> HTTP ${res.status}${text ? ` ${text}` : ""}`);
    }
    const updated = (await res.json()) as PrivateSpeaker;
    return Array.isArray(updated.audioList) ? updated.audioList.filter((x): x is string => typeof x === "string") : [];
  }

  /**
   * Tells one speaker to play a stored sound once. Protect waits for the
   * speaker's own answer: 200 when it said yes, 400 when Protect has it as
   * disconnected, 500 when it refused or never answered.
   *
   * It also answers 200 — and plays nothing — when the sound is not on the
   * speaker's audioList, so a caller must check the list first.
   */
  async playStoredAudio(
    speakerId: string,
    ringtoneId: string,
  ): Promise<{ status: number; ms: number; detail?: string }> {
    const { res, ms } = await this.exchange(
      "POST",
      `/proxy/protect/api/speakers/${encodeURIComponent(speakerId)}/play-audio`,
      { body: { ringtoneId, repeat: 1 }, timeoutMs: STORED_PLAY_TIMEOUT_MS },
    );
    const ok = res.status >= 200 && res.status < 300;
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    return { status: res.status, ms, detail: ok ? "" : detail };
  }

  // ---------------------------------------------------------------------------
  // UniFi OS v2 Alarm Manager — the engine fob button presses actually flow
  // through (nvr.featureFlags.useExternalAlarmManager). Contract verified live
  // against Protect 7.2.105 on 2026-08-28; like everything else in this file
  // it can change on any UniFi OS update.
  // ---------------------------------------------------------------------------

  private async requireJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { res } = await this.request(method, path, body);
    if (res.status < 200 || res.status >= 300) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`${method} ${path} -> HTTP ${res.status}${text ? ` ${text}` : ""}`);
    }
    return (await res.json()) as T;
  }

  /**
   * Flat list of trigger ids the Alarm Manager offers for Protect. A 404 means
   * this UniFi OS has no v2 Alarm Manager at all (older UDM/UNVR firmware) —
   * that is "no triggers", not a transport failure, so it must not be retried.
   */
  async alarmManifestTriggerIds(): Promise<string[]> {
    const { res } = await this.request("GET", "/api/v2/alarms/protect/manifest");
    if (res.status === 404) {
      await res.text().catch(() => "");
      return [];
    }
    if (res.status < 200 || res.status >= 300) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`GET /api/v2/alarms/protect/manifest -> HTTP ${res.status}${text ? ` ${text}` : ""}`);
    }
    const manifest = (await res.json()) as {
      trigger_categories?: { triggers?: { id?: string }[] }[];
    };
    const ids: string[] = [];
    for (const cat of manifest.trigger_categories ?? []) {
      for (const t of cat.triggers ?? []) {
        if (typeof t.id === "string") ids.push(t.id);
      }
    }
    return ids;
  }

  /** Live per-button scope tokens ("<MAC>", "<MAC>:button=panic", …). */
  async listButtonScopes(): Promise<FobButtonScope[]> {
    return this.requireJson<FobButtonScope[]>(
      "GET",
      "/proxy/protect/api/automationManager/external/data/scopes/all-buttons",
    );
  }

  async listAlarms(): Promise<NvrAlarmSummary[]> {
    const { res } = await this.request("GET", "/api/v2/alarms/protect");
    // Same as the manifest: no v2 Alarm Manager on this UniFi OS = no alarms.
    if (res.status === 404) {
      await res.text().catch(() => "");
      return [];
    }
    if (res.status < 200 || res.status >= 300) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`GET /api/v2/alarms/protect -> HTTP ${res.status}${text ? ` ${text}` : ""}`);
    }
    const alarms = (await res.json()) as Record<string, unknown>[];
    return alarms.map((a) => ({
      id: String(a.id ?? ""),
      title: String(a.title ?? ""),
      raw: a,
    }));
  }

  /**
   * Create one "fob button press -> webhook back to the console" alarm.
   * The body is strict Rust serde on the NVR side — field names and the
   * nested-array shapes are exact, so keep this the only place that knows them.
   */
  async createAlarm(spec: AlarmCreateSpec): Promise<string> {
    const body = {
      title: spec.title,
      triggers_data: [
        [
          {
            id: "protect:button.buttonPressed",
            precondition_config: null,
            data: { pressType: spec.pressType },
          },
        ],
      ],
      actions_data: [
        [
          {
            id: "protect:webhook",
            target_ids: [],
            data: {
              url: spec.webhook.url,
              method: "POST",
              auth: { variant: "bearer", token: spec.webhook.token },
            },
          },
        ],
      ],
      scope: { mode: "include", data: { scope_all_buttons: [spec.scopeValue] } },
      suppression: null,
      restriction: null,
    };
    const created = await this.requireJson<{ id?: string }>("POST", "/api/v2/alarms/protect", body);
    if (created.id) return created.id;
    // Fallback: titles embed the mapping id, so they are unique per alarm.
    const match = (await this.listAlarms()).find((a) => a.title === spec.title);
    if (!match) throw new Error("Alarm created but no id returned and title not found in list");
    return match.id;
  }

  /** Delete by id; a 404 means it is already gone, which is the goal state. */
  async deleteAlarm(id: string): Promise<void> {
    const { res } = await this.request("DELETE", `/api/v2/alarms/protect/${id}`);
    if (res.status === 404) {
      await res.text().catch(() => "");
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`DELETE alarm ${id} -> HTTP ${res.status}${text ? ` ${text}` : ""}`);
    }
    await res.text().catch(() => "");
  }
}

interface PrivateGlobal {
  __bellPrivateSession?: PrivateSession;
}

/**
 * One session per process — cookie/CSRF state survives across calls.
 * The instanceof check matters in dev: the cached object outlives hot reloads,
 * so after this module changes the old instance would be missing new methods.
 */
export function getPrivateSession(): PrivateSession {
  const g = globalThis as PrivateGlobal;
  if (!g.__bellPrivateSession || !(g.__bellPrivateSession instanceof PrivateSession)) {
    if (!env.protectUsername || !env.protectPassword) {
      throw new Error("PROTECT_USERNAME / PROTECT_PASSWORD not configured — TTS unavailable");
    }
    g.__bellPrivateSession = new PrivateSession(env.protectUsername, env.protectPassword);
  }
  return g.__bellPrivateSession;
}
