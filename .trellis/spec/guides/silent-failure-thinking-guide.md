# Silent Failure Thinking Guide

> **Purpose**: Some changes fail in places `pnpm test` cannot look, with an error
> that names none of the files you touched. Recognize the shape before you ship.

This guide holds **triggers and symptoms only**. Every rule lives with its owner
(a directory `CLAUDE.md`) and its guard (a test); duplicating a rule here would
just give it a second place to rot.

---

## Gotcha 1: A new module reaches the Background Service Worker through a barrel

**Symptom**: `pnpm test` and `pnpm compile` are green. `pnpm build` fails with

```
Error: Background module graph contains PGlite markers: pglite.wasm (chunks/protocol-*.js), ...
```

The message names a bundler chunk. It names none of your files.

**Cause**: The Background SW runs Chat's tools and the Agent Bridge, so anything
they reach is in that graph. A barrel (`@/lib/collections`, `@/lib/database`)
re-exports far more than the symbol you wanted — one hop lands on drizzle and the
PGlite runtime, which must never enter the SW bundle.

**Trigger — ask this whenever**:

- a Knowledge Tool, `lib/chat/*` or `lib/agent-bridge/*` module gains an import
- a module those reach transitively gains one (the chain matters, not the file)
- you write `import type` from a barrel in such a module — erasure is what keeps
  it safe, so deleting one `type` keyword is a build break with no local signal

**Prevention checklist**:

- [ ] Import the leaf, not the barrel (`@/lib/database/db-state`, not `@/lib/database`)
- [ ] Run `pnpm build`, not just `pnpm test` — this class is invisible to vitest
- [ ] Extend `tests/agent-bridge-background-bundle-contract.test.ts` to cover the
      new link, so the next person gets a named failure in seconds
- [ ] Owners: `lib/collections/CLAUDE.md`, `lib/agent-bridge/CLAUDE.md`,
      `scripts/check-background-bundle.mjs`

---

## Gotcha 2: A tool's known limit lives only in prose

**Symptom**: Everything passes, and the model confidently gives advice that is
permanently wrong — "still processing, check back later" about work that will
never advance.

**Cause**: A limit written in a PRD, a JSDoc or a review comment is invisible to
the model. If the tool's returned fields imply one story and the limit tells
another, the model believes the fields. Worse, nothing reds when the limit
changes, because prose has no guard.

**Trigger — ask this whenever** a tool exposed to a model (Chat or Agent Bridge —
they carry the identical tool set) has a blind spot: a state it cannot read, a
capability it deliberately omits, a denominator it cannot know.

**Prevention checklist**:

- [ ] State the limit in the **model-facing** text — the `description`, the
      system prompt, `skills/favbase/SKILL.md` — not only in a code comment
- [ ] Say what the reader should *do* instead, or they will pick the wrong action
      themselves ("a static count means Settings, not try-again-later")
- [ ] Guard it by **deriving** the honest set from the same function the tool
      calls, then asserting the model-facing text names each member. A hand-written
      list of limits rots the moment the blind spot is fixed; a derived one reds.
      Pattern: `lib/chat/tools.test.ts`
- [ ] Owners: `lib/chat/CLAUDE.md`, `skills/favbase/CLAUDE.md`

---

## Gotcha 3: The id matches because it is an echo; the content is someone else's

**Symptom**: Stored content belongs to a different item — one video's transcript
is another video's subtitles — yet every id along the way agrees: the request,
the cache key, the response's `videoId`. Tests are green and a line-by-line
review of the chain finds nothing wrong.

**Cause**: The only identity the chain compares is one it carried itself. The
pipeline stamps the requested id onto the response, and a cache is keyed by
whatever id its writer claims. When the remote API returns another item's content
inside a correct envelope (Bilibili's non-wbi `x/player/v2`, docs/29 C1), a gate
on that id is a tautology — the 4dad4df gate says so in its own commit message.
A shared cache is only as trustworthy as its least trustworthy writer: one bad
writer poisons every reader that treats a hit as fact.

**Trigger — ask this whenever**:

- you add a gate that compares an id the pipeline carried along: what would it
  compare if the *content* were wrong?
- you persist or cache remote content under the id you *asked for*
- you add a writer to a cache another runtime reads as truth (`vc:*` via
  `CACHE_SUBTITLE`, read by the transcription pipeline's first step)

**Prevention checklist**:

- [ ] Find an owner marker inside the content and check it before trusting the
      content (a Bilibili original AI subtitle file is named `{aid}{cid}{md5}`).
      A marker has three states — names us, names someone else, names nobody —
      and "names nobody" is not "someone else". `ownsSubtitleUrl` passes uploader
      CC and B站's machine translations (a bare md5), and fails closed only on a
      claim it cannot verify (missing `aid`). Reading a bare name as foreign
      refused every translated zh track (docs/29 Step 1b; URL-shape drift, §7)
- [ ] Judge the marker over everything one response returned, not just the item
      you picked: the picked item may name nobody while its sibling names someone
      else. Pattern: the whole-list check in `fetchSubtitle`. Then write down the
      flip side: when nothing in the response names an owner, there is nothing to
      compare and it passes — decide that on purpose (docs/29 Step 1b「残留」)
- [ ] When a probe applies your rule, its labels are the rule's verdicts, not
      ground truth. Before acting on "FOREIGN", check whether the item is the same
      across requests and endpoints and appears in a known-good response — that is
      how docs/29 E1's five "foreign" tracks turned out to be the video's own
- [ ] Take the comparison key from your own request, not the response, so a
      wholly foreign response still mismatches
- [ ] Lock it with a red-green test whose fixture is a real foreign response, not
      an invented one. Pattern: `lib/bilibili/bilibili-api.test.ts`
- [ ] Owners: `lib/bilibili/CLAUDE.md` (`fetchSubtitle` / `ownsSubtitleUrl`),
      docs/29 §2-§3

---

## Gotcha 4: The check that cannot fail, and the gate that looks dead

**Symptom**: A test named after a rule stays green when the rule is broken; or
a logged-out user can still browse, and the UI says they are logged in.

**Cause**: Two shapes met in docs/29 Step 4, both found only by trellis-check:

- **Vacuous assertion.** "No `Cookie` header" was asserted with
  `Object.keys(init.headers)`. `RequestInit.headers` also takes a
  `[name, value][]` array (keys read as `'0'`) and a `Headers` instance (keys
  read as `[]`), so a Cookie written either way passed. The assertion only
  covered the shape the current code happened to use.
- **Gate that looks dead.** Once `fetchFavVideos` stopped taking `auth`, its
  callers' `await checkAuth()` produced no used value — it reads as dead code.
  But it is the only thing that turns "logged out" into `BiliAuthError` before a
  request, and a public folder's `resource/list` answers anonymously, so
  deleting it fails nothing: the page loads and the hook reports `logged_in`.

docs/27 Step 6 turned up two more, again found only by trellis-check:

- **Vacuous presence.** The rule was "the `item_exists=false` clause names
  `searchKnowledgeBase` as the next step", and the test asserted it with
  `toContain('searchKnowledgeBase')` over the whole description. The first
  sentence already says that word, so deleting the clause's instruction left
  the test 19/19 green.
- **The copy that looks alive**, the mirror image of the dead-looking gate.
  `AliasFlag.help` held `1-20 (default 8)` and was treated as a visible
  second copy of the `top_k` range. A user decision was argued from it and a
  guard was written for it. Nothing had ever rendered it (`usage()` only calls
  `aliasUsageLine`, which prints `[--limit <top_k>]`). The guard protected
  text that no one could see, and the premise behind the decision was false.

**Trigger — ask this whenever**:

- you assert the *absence* of something: does the reader see every shape the
  input type allows?
- you assert that a text *contains* a token the text may already contain
  somewhere else
- you are about to sync, guard or argue from a "copy" of a fact: which code
  path shows it to someone?
- a call's result stops being used after a refactor, but the call has to stay

**Prevention checklist**:

- [ ] Before trusting a new assertion, break the code on purpose in every
      allowed input shape and watch it go red. Pattern: `writtenHeaderNames` in
      `lib/bilibili/bilibili-api.test.ts`
- [ ] When a test asserts a refusal, also assert *what* the refusal names, or
      it stays green while the code refuses for the wrong reason. docs/29 Step 1b's
      case C was predicted green on the old code (it did refuse — the wrong track);
      only "the log names the foreign track" made it red. Pattern: the
      `with machine-translated tracks` cases in `lib/bilibili/bilibili-api.test.ts`
- [ ] Scope a presence assertion to the clause the rule is about (for example,
      split on `。` and search only the sentence that introduces the state), then
      delete the instruction and watch it go red. Pattern: the "next step"
      cases in `lib/chat/tools.test.ts`
- [ ] When the code under test swallows every failure (an advisory check that
      returns `null`), a "make the call fail" guard is vacuous: the test stays
      green because the rejection gets swallowed. Record the calls instead and
      assert that there are none. Pattern: the fetch recorder in
      `packages/favbase/test-setup.ts` (docs/27 Step 2). A temporary test that
      wired in the real `fetch` passed its own assertions, and only the
      recorder turned it red
- [ ] When the contract is what gets **printed**, assert on the printed shape.
      `Object.keys` counts a key whose value is `undefined`; `JSON.stringify`
      drops it. docs/30 #3's "every doctor report has seven keys" test stayed
      green with `extension: undefined` until it counted keys after a JSON round
      trip. Pattern: `printedKeys` in `packages/favbase/cli-main-doctor.test.ts`
- [ ] Before treating a field or string as a copy someone reads, grep for its
      *reads*, not its definition, and run the surface that supposedly shows it
      (`favbase --help`). An unread copy gets deleted, not guarded (docs/27 D9)
- [ ] Give a kept-for-its-effect call a one-line comment saying it is a gate, a
      test per caller that deletes-it-and-goes-red, and a line in the owner's
      `CLAUDE.md`. Pattern: the two「refuses to … without a Bilibili login」cases
      in `lib/bilibili/bili-sync-service.test.ts`; owner `lib/bilibili/CLAUDE.md`
      「B 站认证」

---

## Gotcha 5: An error changes exit code, and the agent gets different advice

**Symptom**: The fix is correct and every test passes. The agent, though, now
tells the user to run `favbase setup` because of a typo in the agent's own
command.

**Cause**: SKILL.md's exit-code table *is* the agent's error handling. It maps
each code to an action. docs/27 Step 6 moved `--limit 0` from exit 3 ("read the
stderr message and adjust the arguments") to exit 1, a code shared by usage
errors and missing config. Exit 1's row only knew about missing config ("the
user must run `favbase setup`"), so the moved error picked up that advice.
No test checks what the table *tells the agent to do*.

It happened twice more on 2026-09-24. A skill file `setup` could not write had
no error type, fell into `reportFailure`'s catch-all and exited 2 ("daemon
unreachable — run doctor"). Typing it as exit 1 (5ffe0b8) then reached a
**second** table: `skills/favbase/INSTALL.md` read every exit 1 as "re-run
step 4", so an agent would rerun `setup` forever with the same result.

Each fix gave one failure a type and left the catch-all at exit 2, so the next
untyped failure (an unwritable `daemon.log`, a bad
`FAVBASE_DAEMON_IDLE_MINUTES`) still sent the agent to a doctor that failed on
the same error. docs/30 #2 moved the decision into one module,
`packages/favbase/exit-codes.ts`, and flipped the default to exit 1: an untyped
failure is now shown to the user instead of looping through doctor.

**Trigger — ask this whenever**:

- an error moves to a different exit code, or a new error lands in a code that
  already has a meaning
- a code starts to cover more than one kind of error
- a new failure has no error type of its own: it inherits the default (exit 1,
  "show the user"). Safe, but if doctor could diagnose it, or the agent could
  fix it, classify it in `exit-codes.ts`
- a message names a fix: can it run as written? (`favbase setup --port` alone
  is a usage error; the fix is the settings card's setup command)
- a row sends the agent to a diagnostic command: does that command still
  report under the very failure that sent the agent there? Until docs/30 #3,
  exit 2 said "run `favbase doctor`", and a daemon failure made doctor print
  one stderr line and no report. A rule like "report X on **both** output
  paths" is the symptom: the next path forgets it. Doctor now has one output
  path; a new check returns its failure as a value (owner: the `doctor.ts`
  entry in `packages/favbase/CLAUDE.md`)

**Prevention checklist**:

- [ ] Reread the destination row as the agent would, in **both** tables:
      `skills/favbase/SKILL.md` (an agent using favbase) and
      `skills/favbase/INSTALL.md` (an agent installing it). Does its action fit
      the error that just arrived? `packages/favbase/exit-codes.test.ts`
      reconciles every row of both (and the npm README's) with the module, but
      only through the anchors it checks: it cannot read a row the way an
      agent does
- [ ] INSTALL.md is read from `main` by an agent that installs the **published**
      CLI. Check each row you change against the last release's behaviour too
- [ ] If a code covers several kinds of error, give the row a way to tell them
      apart using something the agent can see in the output (usage errors end
      with `Run favbase --help for usage.`)
- [ ] Lock that marker by quoting the CLI's *actual* output into SKILL.md in a
      test, rather than a hand-typed copy. Pattern: the `--limit 0` case in
      `packages/favbase/cli-main.test.ts`
- [ ] Owners: `packages/favbase/exit-codes.ts` (the classification),
      `skills/favbase/CLAUDE.md`, `packages/favbase/CLAUDE.md`

---

## Gotcha 6: The promise times out, but the process does not exit

**Symptom**: The code has a 1.5 s budget, the promise resolves on time and the
tests pass. But once in a while a `favbase search` takes 8-10 s from spawn to
exit, and nothing reproduces it on demand.

**Cause**: `AbortSignal.timeout` only makes `fetch` reject. The TCP connect or
TLS handshake it has already started is not cancelled. That socket keeps the
event loop alive until undici's own 10 s connect timeout expires. An agent
waits for the process to **exit**, not for stdout, so it gets the full 10 s.
docs/27 Step 2 measured this with a local TLS tarpit: `main` resolved at
1.57 s and the process lived 10.1-10.8 s. On this machine Clash fake-ip
answers DNS instantly, so the hang happens at the handshake. A stalled DNS
lookup is worse: libuv joins its threadpool on exit, so even `process.exit`
waits for `getaddrinfo`, which measured 12.2 s.

**Trigger — ask this whenever**:

- a CLI or a short-lived process gains a network call that has a timeout
- a "budget" is asserted on a promise instead of on the process

**Prevention checklist**:

- [ ] Measure **process lifetime from spawn to exit**, against an endpoint that
      accepts TCP and then never answers (a tarpit), not just an unroutable
      one. Pattern: the "exits within the update-check budget" case in
      `packages/favbase/integration.test.ts`. It redirects `fetch` with an
      `--import` preload, so production gets no test hook
- [ ] Exit explicitly once work is done, but flush stdout and stderr first.
      Unflushed, `process.exit` truncated an 8 MB piped stdout to 65536 bytes.
      Pattern: `packages/favbase/cli.ts`
- [ ] Name the residual you cannot fix in-process (a DNS lookup that never
      returns) and decide on it. Moving the query to a detached child is the
      only full fix, and that changes when the result can be shown
- [ ] Owners: `packages/favbase/CLAUDE.md` (`cli.ts`, `update-check.ts`)

---

## Gotcha 7: The value that only reached a log line

**Symptom**: A triage question has an obvious query ("were all mismatched
transcripts official?"), and the query cannot run: the database has no such
column. The value was present at the write site the whole time.

**Cause**: Four shapes met in docs/29 Step 5 (defect C6):

- **Logged, not stored.** `persistContentChunks(bvid, rows, source)` received
  `'official' | 'asr'` and passed it only to `console.info`. The write seam
  had no parameter for it, so the value went to the log and never reached the
  row.
- **Optional slot.** When you add the slot, an optional parameter that
  defaults to NULL brings C6 back for every caller that forgets it, and `tsc`
  says nothing.
- **Stale sibling.** A column that describes another column (provenance, hash,
  language) and is written only on insert, or by only one of the text's
  writers, survives a later overwrite of that text. The row then carries an
  `'asr'` label on text that came from somewhere else.
- **Name only in the entity.** A CHECK written inline in migration SQL gets
  a name PG generates itself (`items_content_state_check`). The name in
  Drizzle's `check()` is read by nothing, because this repo has no drizzle-kit.
  A later `DROP CONSTRAINT IF EXISTS chk_content_state` is a silent no-op, and
  the old constraint keeps rejecting (PGlite, measured).

**Trigger — ask this whenever**:

- a write function receives a value that it only logs
- you add a column that describes another column
- you add a parameter to a shared write seam
- a migration creates, drops or replaces a constraint

**Prevention checklist**:

- [ ] If a value is worth logging at the write site, ask whether the triage
      you will run later needs it in the row
- [ ] Make the new slot required and nullable (`T | null`), with no default:
      `tsc` then lists every caller, and `null` has to be written on purpose.
      Pattern: `persistExistingItemContent`; owner `lib/ingest/CLAUDE.md`
- [ ] Write the describing column in the same upsert as the text, in both
      `values` and `onConflictDoUpdate.set`, and in every writer of that text.
      A writer with nothing to say writes `null`. Guard it with one
      overwrite-then-read test per writer. Pattern: the subtitle source cases
      in `lib/ingest/ingest.test.ts`
- [ ] Red-first on a schema change makes every new test red for one reason
      (`column … does not exist`), so it proves the column and nothing else.
      Mutate each write site on its own and watch exactly one test go red.
      docs/29 Step 5 had four cases that could not be told apart until this
      was done
- [ ] Name every constraint in the migration SQL (`CONSTRAINT <name>`) with the
      entity's name, and assert that name in the rejection test. Owner:
      `lib/database/migrations/CLAUDE.md` (v001's `content_state` is the known
      residual)

---

## Gotcha 8: The new argument an older extension drops without a word

**Symptom**: A new CLI flag (`favbase tags --query rust`) returns a valid
result that ignored the flag: the whole unfiltered tag list. No error, no exit
code, nothing on stderr.

**Cause**: The extension and the CLI ship separately (Chrome Web Store, npm).
`lib/agent-bridge/tool-registry.ts` validates arguments with the tool's own
`z.object`, and zod strips unknown keys by default (zod 4.4.3, measured), so an
extension older than the argument accepts the call and runs it without the
argument. The WebSocket envelope is strict (`lib/agent-bridge/CLAUDE.md`), the
tool's `args` are not. Making the schema strict now does not help: installed
extensions keep the schema they shipped with.

**Trigger — ask this whenever** a Knowledge Tool gains an input argument and a
CLI alias flag or SKILL.md starts teaching it.

**Prevention checklist**:

- [ ] Ship an additive output field with the argument, so a caller can tell
      "honoured" from "the extension predates it" by the field's absence.
      Pattern: `listTags`' `truncated`
- [ ] Tell the agent in SKILL.md what an older extension's output looks like
      and what to do instead
- [ ] Decide whether the npm release that teaches the argument waits for the
      extension release that implements it; the window between them is the
      residual
- [ ] Owners: `lib/chat/CLAUDE.md` (模型可见面), `skills/favbase/CLAUDE.md`

---

## Gotcha 9: A dependency logs the failure, and the next step reads "nothing there"

**Symptom**: One open fails with an error that names neither the library nor
the data (`Cannot read properties of undefined (reading 'getSize')`). The next
open succeeds on a database with your tables gone. Tests with fakes are green,
because a fake has no existence check to swallow the throw.

**Cause**: `OpfsAhpFS` only logs a file handle it could not open. `lstat` on that
file then throws, PGlite's existence check reads any failure as "missing", and
"missing" has a destructive default: initdb writes a fresh cluster over the live
library (docs/42 R4, §4 F6). A check after the call returns is too late, because
the damage happens inside the call.

**Trigger — ask this whenever**:

- a dependency logs instead of rethrowing, or cannot settle on failure
  (`new Promise(async ...)`)
- "does not exist" leads to a write: create, initialize, overwrite, reset
- a one-way switch (a marker, a migration flag) rests on a step that can fail
  without saying so

**Prevention checklist**:

- [ ] Stop the operation before its first write, not after it returns
- [ ] Tell "absent" from "could not read" before any branch that creates
- [ ] Inject the failure on the real platform: hold the handle, empty the state
      file. A fake encodes what you already believed
- [ ] After the injected failure, release it, reopen, and assert the **data**,
      not the error message
- [ ] Owners: docs/42 R4 and R14, `lib/database/worker/opfs-storage.ts`
