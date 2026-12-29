"use client";

import { useEffect, useState } from "react";
import { Switch } from "@astryxdesign/core";
import { useSession } from "next-auth/react";

import { api } from "~/trpc/react";
import { AstryxScope } from "~/app/_components/astryx-scope";

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export function PushToggle() {
  const [supported, setSupported] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>("default");
  /** The endpoint this browser is subscribed under, for whichever account. */
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const signedIn = useSession().status === "authenticated";
  const utils = api.useUtils();
  const statusQuery = api.push.status.useQuery(
    { endpoint: endpoint ?? "" },
    { enabled: signedIn && endpoint != null },
  );
  const subscribed = endpoint != null && statusQuery.data?.subscribed === true;
  const notReady = statusQuery.isLoading;
  const vapidQuery = api.push.vapidKey.useQuery(undefined, { retry: false });
  const subscribeMut = api.push.subscribe.useMutation();
  const unsubscribeMut = api.push.unsubscribe.useMutation();

  useEffect(() => {
    if ("serviceWorker" in navigator && "PushManager" in window) {
      setSupported(true);
      setPermission(Notification.permission);
      navigator.serviceWorker.ready.then(async (reg) => {
        const sub = await reg.pushManager.getSubscription();
        setEndpoint(sub?.endpoint ?? null);
      }).catch(() => {
        /* push unavailable — toggle stays off */
      });
    }
  }, []);

  if (!supported) return null;
  if (!signedIn) {
    return (
      <a
        href="/login"
        className="text-xs text-zinc-600 underline underline-offset-2 dark:text-zinc-400"
      >
        Sign in to get push notifications
      </a>
    );
  }

  const enable = async () => {
    if (!vapidQuery.data?.publicKey) return;
    setBusy(true);
    try {
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== "granted") return;
      const reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidQuery.data.publicKey),
      });
      const keys = sub.toJSON().keys!;
      await subscribeMut.mutateAsync({
        endpoint: sub.endpoint,
        p256dh: keys.p256dh!,
        auth: keys.auth!,
      });
      utils.push.status.setData({ endpoint: sub.endpoint }, { subscribed: true });
      setEndpoint(sub.endpoint);
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await unsubscribeMut.mutateAsync({ endpoint: sub.endpoint });
        await sub.unsubscribe();
      }
      setEndpoint(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AstryxScope>
      <Switch
        label={busy ? "Push notifications: working" : "Push notifications"}
        value={subscribed}
        isDisabled={busy || notReady || !vapidQuery.data}
        onChange={(checked) => {
          // Outcome guard: isDisabled is aria-only.
          if (busy || notReady || !vapidQuery.data) return;
          void (checked ? enable() : disable());
        }}
      />
    </AstryxScope>
  );
}
