import { eq } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/node-sqlite";

import { canonicalJson } from "../canonical-json.js";
import { MutationKeyConflictError } from "../errors.js";
import { mutationInvocations } from "./schema.js";
import { requireNonEmpty } from "./validation.js";

type Database = ReturnType<typeof drizzle>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export function readKeyedOutcome<T>(
  reader: Pick<Database, "select">, key: string, operation: string, input: object,
): { outcome: T } | null {
  const prior = reader.select().from(mutationInvocations).where(eq(mutationInvocations.key, key)).get();
  if (!prior) return null;
  if (prior.operation !== operation || prior.semanticInput !== canonicalJson(input)) throw new MutationKeyConflictError();
  return { outcome: JSON.parse(prior.outcome) as T };
}

export function runKeyedWrite<T>(
  database: Database, key: string, operation: string, input: object,
  write: (transaction: Transaction, timestamp: Date) => T,
): T {
  requireNonEmpty(key, "Mutation key");
  return database.transaction((transaction) => {
    const prior = readKeyedOutcome<T>(transaction, key, operation, input);
    if (prior) return prior;
    const timestamp = new Date();
    const outcome = write(transaction, timestamp);
    transaction.insert(mutationInvocations).values({
      key, operation, semanticInput: canonicalJson(input), outcome: JSON.stringify(outcome), createdAt: timestamp,
    }).run();
    return { outcome };
  }, { behavior: "immediate" }).outcome;
}
