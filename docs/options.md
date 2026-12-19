# Plugin options

The options of `workflowsPlugin()`.

| Option | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | `boolean` | `true` | `false` returns the Payload config unchanged: no collections, hooks or tasks |
| `collectionTriggers` | `{ [slug]: true \| { [hook]: true } }` | none | Collections and hooks that can fire triggers, see [hooks](./triggers.md#collection-and-global-hooks) |
| `globalTriggers` | same | none | The same for globals |
| `steps` | `TaskConfig[]` | none | Step types available to workflows |
| `seedWorkflows` | `SeedWorkflow[]` | none | Read-only workflows created and updated at startup |
| `execution.mode` | `'inline' \| 'queue'` | `'inline'` | Where steps run, see [Concepts](./concepts.md) |
| `execution.queue` | `string` | `'default'` | Queue mode: the Payload queue for run jobs |
| `execution.maxInProcessRetryDelay` | `number` (ms) | `5000` | Queue mode: a longer retry delay pauses the run instead of blocking the runner |
| `loopGuard.allowSelfTrigger` | `boolean` | `false` | Let a step's operation start the workflow the step belongs to, see [Workflows that start workflows](./triggers.md#workflows-that-start-workflows) |
| `loopGuard.maxDepth` | `number` | `5` | How many levels deep workflows may start workflows; `0` removes the limit |
| `scheduledTriggers` | `false \| { tick?, queue? }` | `{ tick: '* * * * *', queue: 'default' }` | How often, and on which queue, due scheduled triggers are looked for. `false` registers no task |
| `fieldPolicy` | `{ collections?, globals?, hiddenFields?, hideFromExpressions? }` | none | Fields kept out of runs and expressions, see [Security](./security.md) |
| `stripUserData` | `boolean` | `false` | Leave user objects out of stored runs and store the run's `triggeredBy` field as `<collection>:<id>` instead of the user's email address |
| `access` | per collection slug, a partial Payload `access` object | admin users | See [Access control](./run-as.md#access-control-and-run-as) |
| `runAs.allowSystem` | `({ req }) => boolean \| Promise<boolean>` | nobody | Who may save a workflow that runs as `system` through the admin panel, REST or GraphQL |
| `triggerCacheTTL` | `number` (ms) | `60000` | How long the list of hook triggers is cached; `0` queries on every hook call |
| `httpStep.allowInternalAddresses` | `boolean \| string[]` | `false` | Internal addresses the HTTP step may call: IP addresses, CIDR ranges and host names, or `true` for all. See [Security](./security.md) |
| `debug` | `boolean` | `false` | Log each step's job and its result at info level. Sets the plugin's log level to `info`, so these lines and the plugin's other info lines are written. A more verbose `PAYLOAD_AUTOMATION_LOG_LEVEL` (`debug` or `trace`) is kept |
| `redactFields` | `{ collections?, globals?, hiddenFields?, hideFromExpressions? }` | none | Denylist-only alias of `fieldPolicy`; see [UPGRADING.md](https://github.com/xtr-dev/payload-automation/blob/main/UPGRADING.md#fieldpolicy-replaces-redactfields) |

The plugin's own log lines follow the environment variable `PAYLOAD_AUTOMATION_LOG_LEVEL`: `silent`, `fatal`, `error`, `warn` (default), `info`, `debug` or `trace`. The level of Payload's own logger does not change them, and any other value counts as `warn`. Lines a step's task handler writes itself, such as those of the HTTP step, follow Payload's logger.

Two older variables still work. `PAYLOAD_AUTOMATION_CONFIG_LOG_LEVEL` sets the level of the lines written while the plugin builds the Payload config, such as the warning about an unknown hook.

When it is set, it wins over `PAYLOAD_AUTOMATION_LOG_LEVEL` for those lines. `PAYLOAD_AUTOMATION_LOGGING` is read in place of `PAYLOAD_AUTOMATION_LOG_LEVEL` when that is not set. Both take the same values.
