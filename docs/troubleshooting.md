# Limits and troubleshooting

## Limits and known problems

- **Values under keys named like auth secrets only reach a step from its own configuration.** The keys are `password`, `hash`, `salt`, `apiKey`, `apiKeyIndex`, `resetPasswordToken`, `resetPasswordExpiration` and `_verificationToken`. A value you write under such a key in a step's configuration (`authentication.password` on the HTTP step, `data.password` on `create-document`) reaches the step's handler, also when the value is an expression; the run, the step's job in `payload-jobs` and `steps.<slug>.input` in later steps show `[redacted]` instead.

  Inside a value that an expression returns (`{{trigger.previousDoc}}`), these keys are removed at any depth before the step gets it. Two exceptions: a task whose `handler` is a module path string, or one added to `jobs.tasks` after this plugin, gets its input without these keys; and a `data` value written as a JSON string is stored as written.
- **The loop guard follows the request.** A custom step that calls the Local API without its `req`, and an HTTP step that calls back into your own application, start workflows that the [loop guard](./triggers.md#workflows-that-start-workflows) cannot connect to the run they came from. One hook event starts at most 100 workflows.
- **Order of plugins.** A collection named in `collectionTriggers` must exist when the plugin runs, so a collection added by another plugin needs that plugin listed first (Payload's implicit `users` collection does not count: declare it). The same holds for auth collections whose users author workflows.
- **Step types the plugin cannot wrap.** The plugin wraps the handler of every task that is in `jobs.tasks` when it runs. It cannot wrap a task that a plugin listed later adds to `jobs.tasks`, or one whose `handler` is a module path string.

  Such a step type returns its output to the workflow only with `jobs.deleteJobOnComplete: false`. It always runs as `system`. Its output is logged on the job before the field policy is applied.
- **A trigger or step document in use can still be deleted by trusted code.** The refusal described under [Access control](./run-as.md#access-control-and-run-as) applies where access control applies. A Local API call with the default `overrideAccess: true` deletes the document; the workflow then no longer fires (a deleted trigger) or fails when it starts (a deleted step).
- **Scheduled triggers fire at most once**: a crash between claiming an occurrence and running it skips that occurrence.
- **A running step cannot be interrupted**: after a workflow timeout its HTTP request or write still finishes, and only the result is discarded.
- **No retention**: runs accumulate in `workflow-runs`, and with `jobs.deleteJobOnComplete: false` jobs in `payload-jobs`. Delete old ones yourself.
- **No button in the admin panel** starts or retries a workflow; use the functions under [From code](./triggers.md#from-code).

## When a workflow does not run

Check, in this order:

1. The collection and hook are in `collectionTriggers` / `globalTriggers`.
2. The workflow is published, its `enabled` box is on, and the trigger document is selected on it. A draft never runs; the plugin warns at startup about enabled workflows that are drafts.
3. The trigger's condition is true. One that fails to evaluate counts as false.
4. The change was not made by a step of the same workflow, or more than `loopGuard.maxDepth` workflows deep. The log then says `Workflow not started: …` or `Workflow "<name>" not started: …`, see [Workflows that start workflows](./triggers.md#workflows-that-start-workflows).
5. The trigger document was not changed by another server process less than `triggerCacheTTL` ago. Each process caches the list of triggers for that long.
6. For a scheduled trigger, a job runner with scheduling is running, and for queue mode any job runner.
7. The log does not say `Workflow not started: the database transaction … has already ended` (see [Transactions](./triggers.md#transactions)).

`PAYLOAD_AUTOMATION_LOG_LEVEL=debug` shows which hooks fire and which triggers match.
