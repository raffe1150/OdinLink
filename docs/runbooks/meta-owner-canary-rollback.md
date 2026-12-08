# Meta owner canary rollback

1. Stop durable admission and delivery while keeping managed protection and the
   canonical spend policy in place. Keep processing available for lifecycle
   cleanup. Confirm every worker on the old revision has stopped and no longer
   holds a live send lease before declaring a send freeze.
2. Reconcile all affected tasks and outbox rows by tenant, channel, account and
   conversation. A terminal task does not imply its outbox is terminal. Check
   the task deadline, outbox `knowledge_state`, `knowledge_terminal_reason`, lease
   and provider acknowledgment. A definitively unsent attempt can be stored as
   `FAILED` with terminal reason `DEFINITIVELY_UNSENT` or `LATE_UNSENT`.
   `FAILED` without terminal reason may still be retryable. `EXPIRED` and
   `SUPERSEDED` are terminal. Use provider acknowledgment for `SENT`.
3. Classify already-dispatched requests without a confirmed result as unresolved.
   Let lifecycle recovery record `UNCERTAIN` for ambiguous outcomes or expired
   send claims. Reconcile outbox and financial exposure read-only. Keep any
   uncertain reservation held and do not replay uncertain sends.
4. Remove Meta owner routing and Reference entries together. Keep the financial
   protection tuples until affected work is terminal or formally quarantined as
   uncertain with no live worker or replay path. Keep delivery disabled if any
   nonterminal or unresolved, unquarantined work remains.
5. Remove the protection tuples only after reconciliation. Restore the previous
   approved admission and delivery settings. Empty Meta protection, routing and
   Reference lists restore ordinary foreground traffic. Preserve the existing
   Telegram configuration and explicit Instagram admission exclusion.
