// Unit tests for the `runs` input: request-body shape (count), waiting for
// every queued run, the runs-json output, and input validation. Stubs global
// fetch + the github octokit so scripts/run.js runs end-to-end without network.

const test = require("node:test")
const assert = require("node:assert/strict")

const RUN_PATH = require.resolve("../scripts/run.js")

function freshRun() {
  delete require.cache[RUN_PATH]
  return require(RUN_PATH)
}

function makeCore() {
  const calls = { failed: [], outputs: {}, warnings: [], info: [] }
  return {
    calls,
    setFailed: (m) => calls.failed.push(m),
    setOutput: (k, v) => { calls.outputs[k] = v },
    warning: (m) => calls.warnings.push(m),
    info: (m) => calls.info.push(m),
  }
}

function makeGithub() {
  const calls = { comments: [], statuses: [] }
  return {
    calls,
    rest: {
      issues: {
        listComments: async () => ({ data: [] }),
        createComment: async (params) => { calls.comments.push(params); return { data: { id: 1 } } },
        updateComment: async (params) => { calls.comments.push(params); return { data: { id: 1 } } },
      },
      repos: {
        createCommitStatus: async (params) => { calls.statuses.push(params) },
        listPullRequestsAssociatedWithCommit: async () => ({ data: [] }),
      },
    },
  }
}

function makeContext() {
  return {
    repo: { owner: "acme", repo: "web" },
    sha: "abcdef1234567890",
    payload: {
      pull_request: {
        number: 42,
        title: "test pr",
        head: { ref: "feat/x", sha: "abcdef1234567890", repo: { full_name: "acme/web" } },
      },
    },
  }
}

// A handler's body may be a function of how many times that handler was hit,
// so a run can report `running` on early polls and `completed` later.
function installFetch(scripted) {
  const captured = []
  const hits = new Map()
  const original = global.fetch
  global.fetch = async (url, init) => {
    captured.push({ url, init })
    const handler = scripted.find((s) => url.includes(s.match))
    if (!handler) throw new Error(`unexpected fetch: ${url}`)
    const n = (hits.get(handler) || 0) + 1
    hits.set(handler, n)
    const body = typeof handler.body === "function" ? handler.body(n) : handler.body || {}
    return {
      ok: handler.ok !== false,
      status: handler.status || 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
    }
  }
  const restore = () => { global.fetch = original }
  return { captured, restore }
}

function setEnv(env) {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("EVALS_")) delete process.env[k]
  }
  Object.assign(process.env, {
    EVALS_API_KEY: "sk-test",
    EVALS_PROMPT_ID: "p-1",
    EVALS_URL_MAP: '{"acme.com":"https://preview.fly.dev"}',
    EVALS_WAIT_TIMEOUT_MINUTES: "1",
    EVALS_POLL_INTERVAL_SECONDS: "0.01",
    ...env,
  })
}

const urls = (id) => ({ runId: id, statusUrl: `https://x/api/v1/runs/${id}`, runUrl: `https://x/acme/runs/${id}` })
const done = (id, outcome) => ({ runId: id, status: "completed", prompt: { title: "T" }, report: { slug: `s-${id}`, outcome, reward: { checklist: { a: outcome === "succeeded" ? 1 : 0 } } } })

test("runs omitted: POST body has no count, outputs unchanged, runs-json has the one run", async (t) => {
  setEnv({})
  const { captured, restore } = installFetch([
    { match: "/prompts/p-1/run", body: { ...urls("r-1"), runs: [urls("r-1")] } },
    { match: "/runs/r-1", body: done("r-1", "succeeded") },
    { match: "/runs?promptId=", body: [] },
  ])
  t.after(restore)

  const core = makeCore()
  await freshRun()({ core, github: makeGithub(), context: makeContext() })

  assert.deepEqual(core.calls.failed, [])
  const post = captured.find((c) => c.init && c.init.method === "POST")
  assert.equal(post.init.body, JSON.stringify({ urlMap: { "acme.com": "https://preview.fly.dev" } }))
  assert.equal(core.calls.outputs["run-id"], "r-1")
  assert.equal(core.calls.outputs["final-status"], "completed")
  assert.equal(core.calls.outputs.outcome, "succeeded")
  const runsJson = JSON.parse(core.calls.outputs["runs-json"])
  assert.equal(runsJson.length, 1)
  assert.equal(runsJson[0].runId, "r-1")
  assert.equal(runsJson[0].status, "completed")
})

test("runs omitted against a server without `runs` in the response still works", async (t) => {
  setEnv({ EVALS_RUNS: "1" })
  const { restore } = installFetch([
    { match: "/prompts/p-1/run", body: urls("r-1") },
    { match: "/runs/r-1", body: done("r-1", "succeeded") },
    { match: "/runs?promptId=", body: [] },
  ])
  t.after(restore)

  const core = makeCore()
  await freshRun()({ core, github: makeGithub(), context: makeContext() })

  assert.deepEqual(core.calls.failed, [])
  assert.equal(JSON.parse(core.calls.outputs["runs-json"]).length, 1)
})

test("runs 3: sends count 3, waits for all 3, runs-json lists each run's result", async (t) => {
  setEnv({ EVALS_RUNS: "3" })
  const { captured, restore } = installFetch([
    { match: "/prompts/p-1/run", body: { ...urls("r-1"), runs: [urls("r-1"), urls("r-2"), urls("r-3")] } },
    { match: "/runs/r-1", body: done("r-1", "succeeded") },
    { match: "/runs/r-2", body: (n) => (n < 3 ? { runId: "r-2", status: "running", prompt: { title: "T" } } : done("r-2", "goal_not_met")) },
    { match: "/runs/r-3", body: (n) => (n < 2 ? { runId: "r-3", status: "pending", prompt: { title: "T" } } : done("r-3", "succeeded")) },
    { match: "/runs?promptId=", body: [] },
  ])
  t.after(restore)

  const core = makeCore()
  await freshRun()({ core, github: makeGithub(), context: makeContext() })

  assert.deepEqual(core.calls.failed, [])
  const post = captured.find((c) => c.init && c.init.method === "POST")
  assert.equal(JSON.parse(post.init.body).count, 3)
  assert.equal(captured.filter((c) => c.url.endsWith("/runs/r-2")).length, 3, "polls r-2 until it completes")

  const runsJson = JSON.parse(core.calls.outputs["runs-json"])
  assert.deepEqual(
    runsJson.map((r) => [r.runId, r.status, r.outcome, r.report.reward.checklist.a]),
    [["r-1", "completed", "succeeded", 1], ["r-2", "completed", "goal_not_met", 0], ["r-3", "completed", "succeeded", 1]],
  )
  assert.equal(runsJson[1].runUrl, "https://x/acme/runs/r-2")
  // Existing outputs still describe the first run.
  assert.equal(core.calls.outputs["run-id"], "r-1")
  assert.equal(core.calls.outputs.outcome, "succeeded")
})

test("runs 3: the action fails when any run fails, naming each failed run", async (t) => {
  setEnv({ EVALS_RUNS: "3" })
  const { restore } = installFetch([
    { match: "/prompts/p-1/run", body: { ...urls("r-1"), runs: [urls("r-1"), urls("r-2"), urls("r-3")] } },
    { match: "/runs/r-1", body: done("r-1", "succeeded") },
    { match: "/runs/r-2", body: { runId: "r-2", status: "failed", failureReason: "sandbox died", prompt: { title: "T" } } },
    { match: "/runs/r-3", body: done("r-3", "succeeded") },
    { match: "/runs?promptId=", body: [] },
  ])
  t.after(restore)

  const core = makeCore()
  await freshRun()({ core, github: makeGithub(), context: makeContext() })

  assert.equal(core.calls.failed.length, 1)
  assert.match(core.calls.failed[0], /1 of 3 eval runs failed: r-2: sandbox died/)
  assert.equal(JSON.parse(core.calls.outputs["runs-json"])[1].failureReason, "sandbox died")
})

test("runs 3 against a server that queued one run fails loudly", async (t) => {
  setEnv({ EVALS_RUNS: "3" })
  const { restore } = installFetch([
    { match: "/prompts/p-1/run", body: urls("r-1") },
  ])
  t.after(restore)

  const core = makeCore()
  await freshRun()({ core, github: makeGithub(), context: makeContext() })

  assert.equal(core.calls.failed.length, 1)
  assert.match(core.calls.failed[0], /start response must list 3 runs/)
})

test("runs 3: a 5xx on the start POST is not retried and says runs may have been queued", async (t) => {
  setEnv({ EVALS_RUNS: "3" })
  const { captured, restore } = installFetch([
    { match: "/prompts/p-1/run", ok: false, status: 502, body: { error: "bad gateway" } },
  ])
  t.after(restore)

  const core = makeCore()
  await freshRun()({ core, github: makeGithub(), context: makeContext() })

  assert.equal(captured.filter((c) => c.init && c.init.method === "POST").length, 1, "must not retry a batch POST")
  assert.equal(core.calls.failed.length, 1)
  assert.match(core.calls.failed[0], /up to 3 runs may have been queued, check the dashboard/)
})

test("runs 1: a 5xx on the start POST is still retried", async (t) => {
  setEnv({})
  let posts = 0
  const { restore } = installFetch([
    { match: "/prompts/p-1/run", ok: false, status: 503, body: () => { posts++; return { error: "unavailable" } } },
  ])
  t.after(restore)

  const core = makeCore()
  await freshRun()({ core, github: makeGithub(), context: makeContext() })

  assert.equal(posts, 3, "single-run POST keeps its 3 attempts")
  assert.equal(core.calls.failed.length, 1)
  assert.doesNotMatch(core.calls.failed[0], /may have been queued/)
})

test("runs rejects 0, 11 and non-integers before any request", async (t) => {
  const { captured, restore } = installFetch([])
  t.after(restore)

  for (const raw of ["0", "11", "2.5", "abc", "-1"]) {
    setEnv({ EVALS_RUNS: raw })
    const core = makeCore()
    await freshRun()({ core, github: makeGithub(), context: makeContext() })
    assert.equal(core.calls.failed.length, 1, `should fail for runs=${raw}`)
    assert.match(core.calls.failed[0], /runs must be an integer from 1 to 10/)
  }
  assert.equal(captured.length, 0, "must not call the API for an invalid runs value")
})
