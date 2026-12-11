/**
 * The message for a workflow start that was refused because the request it
 * was called with carries a database transaction that has already ended.
 *
 * A caller passes its request so that the workflow starts when the caller's
 * transaction commits, and not at all when it is rolled back. Once that
 * transaction has ended there is no commit left to wait for, and whether it
 * was committed or rolled back can no longer be told. Starting the workflow
 * anyway would run it for changes that may not be stored, so the start is
 * refused and the caller is told why.
 *
 * `what` names the refused action and starts the sentence, for example
 * "Workflow 12".
 */
export const transactionEndedMessage = (what: string): string =>
  `${what} was not started: the request it was called with carries a database transaction that has already ended, so it cannot wait for that transaction's commit. Call it while the transaction is open, or with a request that is not part of a transaction.`
