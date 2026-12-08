import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: fetchMock,
}));

import { FormData, Response } from "undici";
import { PrivateSession } from "@/lib/protect/private";

type Reply = { status: number; body?: string };
type Call = { method: string; path: string; query: string; body: unknown; contentType?: string; signal?: unknown };

/** Routes by "METHOD path"; login always succeeds. Returns the non-login calls. */
function protect(routes: Record<string, Reply[]>) {
  const calls: Call[] = [];
  fetchMock.mockImplementation(
    async (url: string, init: { method: string; body?: unknown; headers: Record<string, string>; signal?: unknown }) => {
      const u = new URL(url);
      if (u.pathname === "/api/auth/login") {
        return new Response("{}", { status: 200, headers: { "set-cookie": "TOKEN=t; Path=/" } });
      }
      calls.push({
        method: init.method,
        path: u.pathname,
        query: u.search,
        body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
        contentType: init.headers["Content-Type"],
        signal: init.signal,
      });
      const reply = routes[`${init.method} ${u.pathname}`]?.shift();
      if (!reply) throw new Error(`unexpected call: ${init.method} ${u.pathname}`);
      return new Response(reply.status === 204 ? null : (reply.body ?? ""), { status: reply.status });
    },
  );
  return calls;
}

const SPEAKER = "6a000000000000000000aaaa";
const RING = "11111111-aaaa-bbbb-cccc-000000000001.mp3";
const PLAY = `/proxy/protect/api/speakers/${SPEAKER}/play-audio`;
const FILES = "/proxy/protect/api/files/ringtones";

beforeEach(() => {
  fetchMock.mockReset();
});

describe("WebRTC speaker release", () => {
  it.each([200, 500])("checks the response to the speaker-specific stop (HTTP %i)", async status => {
    const path = "/proxy/protect/api/speakers/test%2Froom/stop-stream";
    const calls = protect({ [`POST ${path}`]: [{ status }] });
    const controller = new AbortController();
    const stopping = new PrivateSession("u", "p").stopSpeakerStream("test/room", controller.signal);
    if (status === 200) await stopping;
    else await expect(stopping).rejects.toThrow("HTTP 500");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path, method: "POST", signal: controller.signal });
  });

  it("cannot send a stale stop after a slow login outlives its deadline", async () => {
    const login = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(login.promise);
    const controller = new AbortController();
    const session = new PrivateSession("u", "p");
    const stopping = session.stopSpeakerStream(SPEAKER, controller.signal);
    controller.abort(new Error("expired"));
    await expect(stopping).rejects.toThrow("expired");
    login.resolve(new Response("{}", { headers: { "set-cookie": "TOKEN=test" } }));
    await session.authHeaders();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("PrivateSession — sounds stored on the speakers", () => {
  it("tells one speaker to play a stored sound once, with a limit on the wait", async () => {
    const calls = protect({ [`POST ${PLAY}`]: [{ status: 200, body: "{}" }] });
    const r = await new PrivateSession("u", "p").playStoredAudio(SPEAKER, RING);

    expect(r.status).toBe(200);
    expect(r.detail).toBe("");
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ ringtoneId: RING, repeat: 1 });
    expect(calls[0].contentType).toBe("application/json");
    // Without a limit a speaker that never answers would hold the bell forever.
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("hands a refusal back as an answer to be read — it does not throw, and does not ask again", async () => {
    const calls = protect({ [`POST ${PLAY}`]: [{ status: 500, body: "" }] });
    const r = await new PrivateSession("u", "p").playStoredAudio(SPEAKER, RING);
    expect(r.status).toBe(500);
    expect(calls).toHaveLength(1);
  });

  it("replaces a speaker's list of stored sounds and returns what Protect now holds", async () => {
    const path = `/proxy/protect/api/speakers/${SPEAKER}`;
    const calls = protect({ [`PATCH ${path}`]: [{ status: 200, body: JSON.stringify({ id: SPEAKER, audioList: ["a", RING] }) }] });
    const list = await new PrivateSession("u", "p").setSpeakerAudioList(SPEAKER, ["a", RING]);

    expect(list).toEqual(["a", RING]);
    expect(calls[0].body).toEqual({ audioList: ["a", RING] });
  });

  it("a list change and a delete are cut off at the limit their caller gives them, and have none otherwise", async () => {
    const speaker = `/proxy/protect/api/speakers/${SPEAKER}`;
    const file = `${FILES}/${RING}`;
    const ok = { status: 200, body: JSON.stringify({ id: SPEAKER, audioList: [RING] }) };
    const calls = protect({ [`PATCH ${speaker}`]: [ok, ok], [`DELETE ${file}`]: [{ status: 204 }, { status: 204 }] });
    const session = new PrivateSession("u", "p");

    await session.setSpeakerAudioList(SPEAKER, [RING], 900);
    await session.deleteRingtone(RING, 900);
    await session.setSpeakerAudioList(SPEAKER, [RING]);
    await session.deleteRingtone(RING);

    expect(calls.map((c) => c.method)).toEqual(["PATCH", "DELETE", "PATCH", "DELETE"]);
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
    expect(calls[1].signal).toBeInstanceOf(AbortSignal);
    expect(calls[2].signal).toBeUndefined();
    expect(calls[3].signal).toBeUndefined();
  });

  it("a list change Protect refuses is an error, with Protect's reason", async () => {
    const speaker = `/proxy/protect/api/speakers/${SPEAKER}`;
    protect({ [`PATCH ${speaker}`]: [{ status: 400, body: '{"error":"Unknown ringtone"}' }] });
    await expect(new PrivateSession("u", "p").setSpeakerAudioList(SPEAKER, [RING], 900)).rejects.toThrow(
      /HTTP 400 .*Unknown ringtone/,
    );
  });

  it("one limit covers the whole call, a repeat after signing in again included", async () => {
    const speaker = `/proxy/protect/api/speakers/${SPEAKER}`;
    const calls = protect({
      [`PATCH ${speaker}`]: [{ status: 401 }, { status: 200, body: JSON.stringify({ id: SPEAKER, audioList: [RING] }) }],
    });
    await new PrivateSession("u", "p").setSpeakerAudioList(SPEAKER, [RING], 900);

    expect(calls).toHaveLength(2);
    expect(calls[1].signal).toBe(calls[0].signal);
  });

  it("uploads an MP3 as a file marked for speakers and returns every file Protect made from it", async () => {
    const made = [
      { id: "22222222.ogg", originalName: "bell-console-abc" },
      { id: "22222222.mp3", originalName: "bell-console-abc" },
    ];
    const calls = protect({ [`POST ${FILES}`]: [{ status: 200, body: JSON.stringify(made) }] });
    const out = await new PrivateSession("u", "p").uploadRingtone(Buffer.from("mp3 bytes"), "bell-console-abc.mp3");

    expect(out).toEqual(made);
    expect(calls[0].query).toBe("?supportedBy=speaker");
    // The form sets its own multipart Content-Type; a JSON one would break it.
    expect(calls[0].contentType).toBeUndefined();
    const form = calls[0].body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const file = form.get("file");
    if (!file || typeof file === "string") throw new Error("the upload carried no file");
    expect(file.name).toBe("bell-console-abc.mp3");
    expect(file.type).toBe("audio/mpeg");
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe("mp3 bytes");
  });

  it("an upload Protect refuses is an error, with Protect's reason", async () => {
    protect({ [`POST ${FILES}`]: [{ status: 400, body: '{"error":"Too many ringtones"}' }] });
    await expect(new PrivateSession("u", "p").uploadRingtone(Buffer.from("x"), "a.mp3")).rejects.toThrow(
      /HTTP 400 .*Too many ringtones/,
    );
  });

  it("deleting a sound that is already gone is not an error; any other failure is", async () => {
    const path = `${FILES}/${RING}`;
    protect({ [`DELETE ${path}`]: [{ status: 404 }, { status: 500, body: "boom" }] });
    const session = new PrivateSession("u", "p");
    await expect(session.deleteRingtone(RING)).resolves.toBeUndefined();
    await expect(session.deleteRingtone(RING)).rejects.toThrow(/HTTP 500/);
  });
});
