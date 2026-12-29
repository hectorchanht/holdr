import { TRPCError } from "@trpc/server";

import type { AppDb, BrokerId } from "~/server/d1db";

/**
 * Whose Broker* rows are whose: accountId is "<broker>:<userId>:<account>", so
 * one user's snapshot is one prefix. Futu's token ingest builds the same shape.
 */
export const accountPrefix = (broker: BrokerId, userId: string) => `${broker}:${userId}:`;

/** One broker's rows of one user. A visitor without a session owns none. */
export function ownRows<T extends { broker: string; accountId: string }>(
  rows: T[],
  broker: BrokerId,
  userId: string | undefined,
): T[] {
  if (!userId) return [];
  const prefix = accountPrefix(broker, userId);
  return rows.filter((r) => r.broker === broker && r.accountId.startsWith(prefix));
}

/** The caller's stored positions at one broker, as every broker card shows them. */
export async function ownPositions(db: AppDb, broker: BrokerId, userId: string | undefined) {
  const rows = ownRows(
    await db.brokerPosition.findMany({ orderBy: [{ symbol: "asc" }] }),
    broker,
    userId,
  );
  return {
    positionCount: rows.length,
    lastSyncedAt: rows.reduce<Date | null>(
      (max, r) => (max == null || r.syncedAt > max ? r.syncedAt : max),
      null,
    ),
    positions: rows.map((r) => ({
      id: r.id,
      accountNumber: userId ? r.accountId.slice(accountPrefix(broker, userId).length) : "",
      symbol: r.symbol,
      description: r.description,
      assetCategory: r.assetCategory,
      currency: r.currency,
      quantity: r.quantity,
      markPrice: r.markPrice,
    })),
  };
}

/** The caller's stored trades and cash movements at one broker, newest first. */
export async function ownActivity(db: AppDb, broker: BrokerId, userId: string | undefined) {
  const trades = await db.brokerTrade.findMany({ orderBy: [{ tradeDate: "desc" }] });
  const cashFlows = await db.brokerCashFlow.findMany({ orderBy: [{ dateTime: "desc" }] });
  return {
    trades: ownRows(trades, broker, userId),
    cashFlows: ownRows(cashFlows, broker, userId),
  };
}

/** Delete one user's rows of one broker, and nobody else's. The D1 adapter
 *  implements it; the local Prisma fallback does not. */
export async function deleteOwnRows(db: AppDb, broker: BrokerId, userId: string): Promise<void> {
  const prefix = accountPrefix(broker, userId);
  // Sequential: D1 has no interactive transactions, and these lists are small.
  for (const table of [db.brokerPosition, db.brokerTrade, db.brokerCashFlow]) {
    if (!table.deleteForBroker) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: `A ${broker} sync needs the D1 database binding (not available in this runtime).`,
      });
    }
    await table.deleteForBroker(broker, prefix);
  }
}
