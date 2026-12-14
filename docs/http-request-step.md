# The HTTP request step

`http-request-step` sends one HTTP request and returns the response. Its inputs and outputs are listed under [Built-in step types](./steps.md#built-in-step-types). This page covers when the step fails, which addresses it may call, and what a run stores of its credentials.

## When the step fails

The step fails, with the reason as its `error`, when:

| Reason | `error` |
|---|---|
| The response status is 400 or higher | `HTTP 404 Not Found`, `HTTP 503 Service Unavailable` |
| The request got no response | `Network error: connect ECONNREFUSED 203.0.113.7:443`, `Network error: getaddrinfo ENOTFOUND api.example.com` |
| No complete response within `timeout` | `Request timeout after 30000ms` |
| The address is internal and not allowed | `Request refused: "billing.internal" resolves to 10.0.0.12, a private address. …` |
| The URL is missing, invalid or not http(s), or there are more than 20 redirects | `Invalid URL: …`, `Unsupported URL scheme "ftp:" …`, `Too many redirects …` |

A failed step has no output: the response body of a 4xx or 5xx answer is not available to later steps. A failed step is handled like any other: the workflow's `errorHandling` and the step's retry policy apply (see [Retries and timeout](./retries-and-timeout.md)).

**To accept error statuses**, set the step input `failOnErrorStatus: false` (the checkbox *Fail on error status* in the admin panel). The step then succeeds on every response, and later steps read `steps.<slug>.output.status` and `.body`. Use it for an endpoint where a 404 or 409 is an answer and not a failure.

**`retries` and the step's retry policy.** `retries` (0 to 5) sends the request again inside one attempt of the step, `retryDelay` ms apart. That happens after a network error or timeout, and after a 408, 429 or 5xx response when `failOnErrorStatus` is on. Any other 4xx fails the attempt at once, and so does a refused address. `timeout` applies to each request separately.

The retry policy of the workflow step (`maxRetries`) applies in addition: each of its attempts runs the step, with its `retries`, again. A step with `retries: 2` under a policy with `maxRetries: 3` can send up to twelve requests.

## Internal addresses are blocked

Whoever may write a workflow decides which URL your server calls. To keep that from reaching services that only your server can reach, the step refuses addresses that are not on the public internet:

- loopback: `127.0.0.0/8`, `::1`
- private: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`, `fec0::/10`
- link-local: `169.254.0.0/16` (which holds the cloud metadata service `169.254.169.254`), `fe80::/10`
- unspecified: `0.0.0.0/8`, `::`
- shared and reserved ranges: `100.64.0.0/10`, `192.0.0.0/24`, `198.18.0.0/15`, `240.0.0.0/4`, `64:ff9b:1::/48`, and multicast (`224.0.0.0/4`, `ff00::/8`)
- an IPv6 address that carries an IPv4 address (IPv4-mapped `::ffff:a.b.c.d`, IPv4-compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) is judged by that IPv4 address.

Allow what your workflows need with the plugin option `httpStep.allowInternalAddresses`:

```typescript
workflowsPlugin({
  httpStep: {
    // IP addresses, CIDR ranges and host names.
    allowInternalAddresses: ['10.20.0.0/16', '127.0.0.1', 'billing.internal'],
  },
})
```

- An IP address or CIDR range allows connections to those addresses, by whatever name they were reached.
- A host name allows requests whose URL has exactly that host (no wildcards, no subdomains), whatever it resolves to.
- `true` allows every address. An entry that is none of the three is an error when the config is built.

### What is checked

- **The address the connection is made to.** The step resolves the host name itself and hands the socket the answer it checked. There is no second lookup between the check and the connection, so a name that answers with a public address first and an internal one a moment later (DNS rebinding) is refused. If a name resolves to several addresses and one of them is internal, the request is refused.
- **An address written in the URL**, in any spelling the URL standard accepts: `http://2130706433/` and `http://0x7f.1/` are `127.0.0.1`.
- **Every redirect.** The step follows redirects itself, one request at a time, and checks each target the same way. A redirect to another origin is followed without the credential headers (see the list under [Credentials in stored runs](#credentials-in-stored-runs)), and without the header an `apikey` authentication adds.
- Each request uses a connection of its own, never one that other code in the process opened earlier.

### What is not checked

- **What the remote server does.** A public server that fetches a URL on your behalf, or a public reverse proxy in front of an internal service, is a public address.
- **A host name on the allow list.** Its DNS answer is trusted. List an address or a range instead when you do not control the name's DNS.
- **Internal services on public addresses.** A service that is only protected by "nobody knows the address" or by your server's IP being on its allow list is reachable.
- **Other steps.** The check is part of `http-request-step`. A custom step that makes requests, and the `send-email` step's adapter, are not covered.
- **Other IPv6 transition formats**, such as Teredo (`2001::/32`).
- **Ports.** Any port of a public address can be called.

## Credentials in stored runs

A step's input is stored on the run and on the step's job, where everyone who may read `workflow-runs` or `payload-jobs` sees it. In those copies the following values are replaced by the text `[redacted]`:

| Value | Where it is recognised |
|---|---|
| `token`, `password`, `headerValue` | Inside an `authentication` object |
| A header whose name contains `authorization`, `cookie`, `token`, `secret`, `api-key` / `apikey`, `password`, `signature`, `credential` or `session`, or starts with `x-auth` | Inside a `headers` object |
| `Authorization`, `Proxy-Authorization` | As a key anywhere in the input |
| The password in `https://user:password@host/` | In any text value |
| A key named like a Payload auth secret (`password`, `apiKey`, `hash`, …) that the step's configuration itself has | Anywhere in the step's configuration, see [Field policy](./field-policy.md#why-a-policy-is-needed) |

This holds for every step type, not only the HTTP step, and for values that come from an expression as well as values typed into the configuration.

The copies are: `stepResults[].input` and `context.steps.<slug>.input` of the run, the `input` of the step's job in `payload-jobs`, what the `debug` option logs, and what later steps read as `steps.<slug>.input`. (`context` additionally leaves out every key named `token`.) The step's handler gets the real values, and the request is sent with them. `retryWorkflowRun` and a retry of the step do not read credentials from a stored run: they evaluate the step's configuration again.

Not redacted:

- **The step and workflow documents.** The credential you typed is stored in `automation-steps.config` or the workflow step's `inputOverrides` as plain JSON, readable by everyone who may read those collections.
- **Credentials in other places**: a token in a query string (`?api_key=…`), a secret in the request `body`, a header whose name says nothing (`X-Tenant`).
- **Step outputs.** A response's `Set-Cookie` header or a token in its body is stored as the step's output; later steps may need it.
- **Trigger data.** A token in a webhook body is stored with the run's trigger data.
- **Runs stored before this version.** They keep what they hold until they are deleted.
- **The job of a step type the plugin could not wrap**: a task whose `handler` is a module path string, or one added to `jobs.tasks` after the plugin. Its handler reads the input from its job, so the job holds the real values (without the keys named like auth secrets, which such a handler never receives). The run still shows `[redacted]`.
