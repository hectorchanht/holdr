import { z } from "zod";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "~/server/api/trpc";
import { vapidKeys } from "~/server/push";

/**
 * Web Push subscriptions. Each browser's push endpoint belongs to the signed-in
 * user who turned notifications on there, and only that user's alerts go to it.
 */
export const pushRouter = createTRPCRouter({
  subscribe: protectedProcedure
    .input(
      z.object({
        endpoint: z.string().url(),
        p256dh: z.string(),
        auth: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const owned = { ...input, userId: ctx.session.user.id };
      await ctx.db.pushSubscription.upsert({
        where: { endpoint: input.endpoint },
        update: owned,
        create: owned,
      });
      return { ok: true };
    }),

  unsubscribe: protectedProcedure
    .input(z.object({ endpoint: z.string() }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.pushSubscription.deleteMany({
        where: { endpoint: input.endpoint, userId: ctx.session.user.id },
      });
      return { ok: true };
    }),

  /** Whether this browser gets the caller's alerts: it may be subscribed for another account. */
  status: protectedProcedure
    .input(z.object({ endpoint: z.string() }))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db.pushSubscription.findMany({
        where: { endpoint: input.endpoint, userId: ctx.session.user.id },
      });
      return { subscribed: rows.length > 0 };
    }),

  /** VAPID public key for the client to subscribe. */
  vapidKey: publicProcedure.query(() => {
    const keys = vapidKeys();
    if (!keys) throw new Error("VAPID not configured");
    return { publicKey: keys.publicKey };
  }),
});
