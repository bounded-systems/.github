# receipt

A job that changes something outside its repository leaves a receipt: what it
changed, on whose approval, and what became of it. A failed attempt leaves one too.

```yaml
- uses: bounded-systems/.github/.github/actions/receipt@<sha>
  with: { phase: begin, id: promote, action: worker.deploy, target: "https://example.com" }
- id: deploy
  run: wrangler deploy
- id: readback
  run: curl -fsS https://example.com/version
- if: always()
  continue-on-error: true
  uses: bounded-systems/.github/.github/actions/receipt@<sha>
  with:
    phase: end
    id: promote
    action: worker.deploy
    target: "https://example.com"
    outcome: ${{ steps.deploy.outcome }}
    verified: ${{ steps.readback.outcome }}
    ids: version_id=${{ steps.deploy.outputs.version_id }}
```

Put `begin` right before the change. It records `unknown` and stops the job if it
cannot be kept, while nothing has changed yet. If the runner dies, that receipt is
what remains. When both exist, `end` is the answer.

## v1

An [in-toto Statement v1](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md).
in-toto has no predicate for a deploy or for an outcome, so this one is ours.

| Field | Meaning |
| --- | --- |
| `subject` | What was shipped, by digest. The commit when there is no digest. |
| `predicate.phase` | `begin` or `end` |
| `predicate.action`, `.target` | What was done, and to what |
| `predicate.input` | Repository, commit and git tree. The tree is null when the job has no checkout of that commit |
| `predicate.authorization` | sha256 of the approval request that was redeemed, or null |
| `predicate.result.status` | `succeeded`, `failed`, `unknown`, `not-attempted` |
| `predicate.result.verified` | `yes`, `no`, `not-run`: whether the result was read back |
| `predicate.result.ids` | Ids the other side gave |
| `predicate.execution` | Workflow, job, run and attempt |
| `predicate.at` | When this receipt was written |

`failed` means the command said so. It does not mean nothing changed: look at
`verified` before trying again. A cancelled or timed-out command is `unknown`.

## Why, when, and when it counts

**Why it exists.** Each receipt needs a reader. Name it before adding the step; if
nobody would read it, do not add it. For a deploy, the reader is the repository's
status page, which shows the version that went live. For a publish, it is the next
release, which checks whether the version is already out.

**When it is made.** On every attempt, also a failed or unknown one. It is never
cached or reused.

**When it counts.** It says what one attempt did, at the time in `at`. It does not
prove that a deploy is still live: read the target for that. A `begin` without an
`end` counts as unknown, never as failed. It is not signed, so it is a record and
not an approval.

## What never goes in

Only the inputs are recorded. A value with a query string, an email address, or the
look of a token is replaced with `[withheld]`. This is a second check, not the first:
do not pass a secret. GitHub masks secrets in logs, not in uploaded files.

## How long it is kept

The uploaded file lasts as long as the repository's setting: at most 90 days in a
public repository, 400 in a private one. Use the `path` output to also store it with
what was shipped.
