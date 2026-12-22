# Playback: the agent says it's fixed, Playback proves it

**Playback is a QA agent for Jira, built on Atlassian Forge and Rovo.** Assign it a bug and it
reproduces the bug in a real browser, names the pull request that caused it, briefs whoever fixes it
(a person, Claude Agent for Jira, Rovo Dev, or Claude Code through MCP), and then proves the fix on
the PR's preview by replaying the bug *and every other bug it has ever recorded* before the work item
can move to Done.

Built for **Atlassian Codegeist 2026** (Apps for Software Teams; Best Rovo Agent; Best use of Rovo MCP).

| | |
|---|---|
| Landing page and demo store | https://let-the-dreamers-rise--playback-web.modal.run |
| Demo store with 7 real bugs | https://let-the-dreamers-rise--playback-web.modal.run/demo/ |

## Why

Teams now hand bugs to coding agents. The agent's patch passes the unit tests and the ticket closes.
But research on SWE-bench finds that 29.6% of "plausible" agent patches behave differently from the
developers' real fix, and 7.8% of patches marked correct fail the developers' own tests
(Wang et al., *Are "Solved Issues" in SWE-bench Really Solved Correctly?*, ICSE 2026). That work, and
the work on agent-written reproduction tests, stops at the backend. The customer saw the bug in a
browser; nothing checks the fix there.

Playback closes that loop inside Jira, where the bug report already lives.

## What it does

1. **Reproduce.** Reads the work item (description, acceptance criteria, comments, linked pages), opens
   the app in Chromium, works through it step by step and asserts what *should* happen. It attaches a
   video and screenshots and generates a Playwright test that fails until the bug is fixed. If it
   needs a URL, a step or an expected result, it asks instead of guessing.
   **No model needed.** A ticket reader turns the written steps and expectations into browser actions
   and grounds each one in the live accessibility tree ("says 1 instead of 3" becomes a check that the
   cart badge shows 3). A model can be plugged in for free-form reports; if it is down, the reader
   takes over.
2. **Bisect.** Replays the recorded steps on per-commit preview builds and binary-searches history to
   name the culprit commit and PR (Bitbucket Cloud or a commit list). No model in this loop, so it is
   deterministic. Builds that fail to load count as "skip", never as "bad". The PR is linked on the
   work item.
   **Then it goes to the line.** Playback replays the same steps on the last good and first bad
   builds with V8 block coverage on and diffs what ran: code that executed only on the bad build
   during the failing steps is the bug (differential spectrum-based fault localisation; when the two
   builds ship different source, changed lines that ran rank first). On the demo store it names
   the right commit and the right line for all 7 bugs, for example
   `index.html:168  : subtotal * couponPct / 10`. It also cuts the reproduction to the
   steps that matter with Zeller's delta debugging (ddmin), where every candidate must still fail on
   the bad build *and* pass on the good one.
3. **Hand off.** Posts a fix brief: failing steps, the culprit diff to read first, and the test that
   defines "done". The same tools are exposed through Rovo MCP, so a coding agent can ask
   "which PR broke SHOP-1?" and "add the Playback test to my e2e folder".
4. **Verify.** Given the fix PR's preview URL, replays the recorded bug there, then every other bug
   Playback has recorded in the project. A bug only counts as *brought back* if it passes on main today
   and fails on the preview. Three verdicts: **Fix verified**, **Fix failed**, **Regressed (names the
   bug)**, each with a video.
5. **Release check.** Replays every recorded bug against a release build and attaches one "release
   reel" video with a scorecard.

## Does it work on tickets it has never seen?

We wrote 41 bug reports in the ways people really write them (numbered steps, one-line complaints, "the
badge says 1 after adding it twice", an email from a customer) and committed the expected verdict of each
one before running it. No model, one run each. 31 are about the demo store and 10 about
[TodoMVC](https://github.com/tastejs/todomvc) (React), an open-source app we did not write. Its 2024 build
drops one-letter todos and shows `&` as `&amp;`; its authors fixed both in May 2026, and Playback reproduces
them on the old build and says "not reproduced" on the new one.

| | Right | False "Reproduced" |
|---|---|---|
| First 31 reports, first run | 26 | 0 (all 5 misses asked for more detail) |
| 10 new reports after fixing those, first run | 7 | 1 |
| All 41 after fixing what caused the misses | 41 | 0 |

The first-run rows are the fair ones: we fixed the reader after seeing the misses, so the last row only
shows that the fixes hold. Reports, expected verdicts and every result are in
[`apps/remote/bench`](apps/remote/bench); run it with
`npm run --workspace=apps/remote build && node apps/remote/bench/run.mjs` (about 20 seconds).

## Where it lives in Jira

| Surface | Module | What you do |
|---|---|---|
| Assign | `rovo:agentConnector` (A2A 1.0, streaming) | Assign a bug to Playback; it streams progress and comments the verdict |
| Rovo chat | `rovo:agent` + 4 actions | "Did the coupon bug come back?", "Does the fix on this preview work?" |
| Coding agents | `rovo:mcp` (5 tools) | Claude Code, Cursor, Rovo Dev call Playback through Atlassian's MCP server |
| Issue panel | `jira:issuePanel` (UI Kit) | Run Playback, watch it live, see Reproduced → Culprit → Fix → Ready for Done |
| Project page | `jira:projectPage` (UI Kit) | Every recorded bug and its stage, culprits and lines found, fixes verified, regressions caught |
| JQL | `jira:entityProperty` | `issue.property[playback-index].verdict = "reproduced"` |

## How it maps to the judging criteria

- **Technological implementation.** A real browser agent behind Forge Remote with Forge Invocation
  Token checks; deterministic bisect and verify that replay recorded actions without the model;
  line-level fault localisation from V8 coverage diffs; delta-debugged minimal reproductions;
  generated Playwright tests; ffmpeg video reels; SSRF guard; 95 tests. Not a prompt wrapper: it runs
  with no model at all, and with one, the model only plans the first reproduction.
- **Design.** Native UI Kit panel that tells the whole story on the ticket; comments in ADF with clear
  verdicts; a landing page and demo store built for people to try it themselves.
- **Potential impact.** Every team that hands bugs to coding agents needs proof the fix works where the
  customer saw the bug. Playback turns "cannot reproduce", "who broke it" and "didn't we fix this?"
  into a video on the ticket.
- **Innovation.** AI test explorers look for new bugs, and reproduction agents stop at "yes, it happens".
  Playback carries on: it finds the PR and the line that caused the bug, then checks the fix on the PR
  preview against every bug the project has ever recorded, and says when a fix brings an old one back.
- **Presentation.** See the demo video on the Devpost page.

## Try it

1. Open the [demo store](https://let-the-dreamers-rise--playback-web.modal.run/demo/). It has 7 real
   bugs. `?release=next` loads a build with all of them fixed, `?fix=coupon` fixes one,
   `?break=shipping` puts one back (a careless fix PR), `?build=<sha>` loads the store as it was at a
   commit (for bisect).
2. Install Playback on your Jira site (link on the landing page).
3. Open any work item, find the **Playback** panel and press **Run on the Harbor & Pine demo store**. On
   a work item with no steps it runs the store's sample coupon bug and says so. In about 30 seconds you
   get the video, the culprit commit, the line and a Playwright test.
4. Or write your own: "On <demo store URL>, click Add to cart on the Stoneware Mug three times. The cart
   badge in the header says 1 instead of 3."

## Run it yourself

```bash
npm ci
npm run --workspace=apps/remote build
SCENARIO_DIRECTORY=apps/scenarios FORGE_APP_ID=<your app id> node apps/remote/dist/index.js
```

Optional: set `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL` (any OpenAI-compatible endpoint) to plan
free-form reports with a model.

- Hosting: `modal deploy deploy/modal_app.py` (one container: agent, panel API, browser runner,
  landing page, demo store). A `Dockerfile` is included for any container host.
- Forge app: `apps/forge` (`forge register`, `forge variables set REMOTE_BASE_URL <url>`,
  `forge deploy`, `forge install`).
- Seed a Jira project with the demo bugs: `scripts/seed-jira.mjs`.
- Tests: `npm test --workspace=apps/remote`.

## Trust

Playback acts as the user who asked (Forge user token), opens only allowed hosts, refuses private
network and metadata addresses, never stores page content beyond the evidence it attaches, and uses no
Forge LLM calls.

## Built on

Playback is an independent project, not an Atlassian product. It starts from open source code, used under its licence:

- Atlassian Labs' [explore-forge-remote-agent](https://github.com/atlassian-labs/explore-forge-remote-agent)
  (Apache-2.0): the A2A connector skeleton and the sample scenarios. Its original README is in
  [docs/REFERENCE-IMPLEMENTATION.md](docs/REFERENCE-IMPLEMENTATION.md) and its copyright notice stays in [LICENSE](LICENSE).
- The [`@forge-ahead/remote`](https://github.com/ibuchanan/forge-ahead-remote),
  [`errors`](https://github.com/ibuchanan/forge-ahead-errors) and
  [`logging`](https://github.com/ibuchanan/forge-ahead-logging) packages: Forge Remote token checks, errors and logs.
