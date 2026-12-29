import type { BrokerId } from "~/server/d1db";

/**
 * Whose Broker* rows are whose: accountId is "<broker>:<userId>:<account>", so
 * one user's snapshot is one prefix. Used by IBKR and Questrade; Futu, Webull
 * and Longbridge build the same shape in their own files.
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
