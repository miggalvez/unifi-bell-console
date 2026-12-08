/**
 * Checks that this machine can set up the WebRTC peer that
 * PROTECT_TALKBACK_RTC sends audio over (SILENT — no speaker is involved).
 *
 * It signs in as the console does, connects the peer, says how long that took
 * and over which addresses, and disconnects. Nothing is asked of Protect or of
 * any speaker: a speaker's session only starts when a channel is opened for
 * it, and this opens none.
 *
 * Run it after a UniFi OS update, before trusting the setting again, and on a
 * console with no bells to lose before trying anything new on this path.
 *
 * Usage: npx tsx scripts/talkback-rtc.ts
 */
import { env } from "@/env";
import { getPrivateSession } from "@/lib/protect/private";
import { RtcBridge, shutdownRtc } from "@/lib/protect/rtc-bridge";

async function main(): Promise<number> {
  const bridge = new RtcBridge(getPrivateSession());
  const t0 = performance.now();
  try {
    await bridge.connected();
    const ms = Math.round(performance.now() - t0);
    const route = bridge.route();
    console.log(`Connected to ${env.protectHost} in ${ms} ms${route ? ` (${route})` : ""}.`);
    console.log("No speaker was involved. The peer is being closed again.");
    return 0;
  } catch (err) {
    console.error(`Could not connect: ${(err as Error).message}`);
    console.error("With PROTECT_TALKBACK_RTC on, deliveries would fall back to relaying through Protect.");
    return 1;
  } finally {
    bridge.close();
    await shutdownRtc();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
