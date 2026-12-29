import "server-only";

import { createECDH } from "node:crypto";
import { buildPushPayload } from "@block65/webcrypto-web-push";

/**
 * Web Push sender (RFC 8291 encryption + RFC 8292 VAPID, both from the library).
 * One Worker secret, VAPID_PRIVATE_KEY, is the only key setting: the public half
 * is derived from it, so the two can never drift apart. Replacing that secret
 * cuts off every browser that has already subscribed.
 */

const SUBJECT = "mailto:hello@holdr.lol";
/** A push service that hangs must not hold up the other alerts in the tick. */
const SEND_TIMEOUT_MS = 10_000;

export function vapidKeys(): { publicKey: string; privateKey: string } | null {
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  if (!privateKey) return null;
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
  return { privateKey, publicKey: ecdh.getPublicKey().toString("base64url") };
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** What the service worker (public/sw.js) shows. */
export interface PushMessage {
  title: string;
  body: string;
  url: string;
}

/** "gone": the browser unsubscribed, so delete the row. "failed": keep it, the next alert may get through. */
export type PushResult = "sent" | "gone" | "failed";

export async function sendPush(sub: PushTarget, message: PushMessage): Promise<PushResult> {
  try {
    const keys = vapidKeys();
    if (!keys) {
      console.error("push: VAPID_PRIVATE_KEY not configured");
      return "failed";
    }
    const request = await buildPushPayload(
      { data: { ...message }, options: { ttl: 24 * 60 * 60, urgency: "high" } },
      { endpoint: sub.endpoint, expirationTime: null, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      { subject: SUBJECT, ...keys },
    );
    const res = await fetch(sub.endpoint, { ...request, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    if (res.ok) return "sent";
    // RFC 8030 §7.3: only these two mean the subscription no longer exists.
    if (res.status === 404 || res.status === 410) return "gone";
    // The endpoint is a capability URL: log its host only.
    console.error(`push: ${new URL(sub.endpoint).host} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return "failed";
  } catch (e) {
    console.error("push: send failed:", e);
    return "failed";
  }
}
