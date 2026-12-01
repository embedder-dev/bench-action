# Embedder bench action

Run a step of a GitHub Actions workflow on an [Embedder bench](https://docs.embedder.com/integrations/benches): a machine in your lab with boards, probes and instruments attached.

The action sends the step to Embedder. The bench checks out the workflow's commit, places the files you send, holds the board for the whole run and runs your script. Its output streams into the job log as it runs. When the script exits, the action downloads the artifacts you asked for into the workspace and passes or fails the step with the script's exit code.

The runner never connects to the bench, so the bench needs no inbound network access and the runner can be any GitHub-hosted or self-hosted runner.

## Usage

```yaml
hil:
  needs: build
  runs-on: ubuntu-latest
  permissions: { id-token: write, contents: read }
  steps:
    - uses: actions/download-artifact@v4
      with: { name: firmware }
    - uses: embedder-dev/bench-action@v1
      with:
        bench: office1           # bench name or id
        files: esp32-heartbeat.bin
        run: |
          ./idf.sh flash
          pytest tests/hil --junitxml=results.xml
        artifacts: results.xml
        timeout-minutes: 20
        # server: https://your-backend.example.com   # only on a dedicated Embedder deployment
```

## Before you start

1. **A bench.** Set one up with `embedder bench start` on the lab machine. See [Benches](https://docs.embedder.com/integrations/benches).
2. **The repository is mapped to an Embedder project.** Open the bench's **Connect work** page in the Embedder app and choose **Map** beside the repository.
3. **CI is turned on for the repository on the bench.** On the bench's page in the Embedder app, the **CI** section lists the repositories mapped in the bench's organization. Turn on the switch beside each repository whose workflows may use the bench. CI is off for every repository until you turn it on.
4. **The job can request an OIDC token.** Add `id-token: write` to the job's permissions:

   ```yaml
   permissions:
     id-token: write
     contents: read
   ```

   The action signs in to Embedder with GitHub's OIDC token for the job, so there's no secret to store. Without the permission the step fails with a message telling you to add it.

The full guide is at [Benches in GitHub Actions](https://docs.embedder.com/headless/bench-ci).

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `bench` | yes | | Name or id of the bench. A name is matched without regard to case among the benches in the repository's Embedder organization. If two benches share the name, use the id. |
| `run` | yes | | The script to run on the bench, in a fresh checkout of the workflow's commit. Up to 64 KB. |
| `files` | no | | Files from the workspace to send to the bench, as newline-separated globs relative to the workspace (`*`, `**`, `?`, `[...]` and `{a,b}`). They land at the same paths in the bench's checkout. Each glob must match at least one file. |
| `artifacts` | no | | Newline-separated globs, evaluated in the bench's checkout after the script exits, of files to bring back. They are downloaded into the workspace at the same paths, whether the script passed or failed. |
| `timeout-minutes` | no | `30` | How long the script may run on the bench before the bench stops it, from 1 to 360 minutes. |
| `server` | no | `https://backend-service-prod.embedder.com` | The Embedder backend. Change it only on a dedicated Embedder deployment. |

## Outputs

| Output | Description |
| --- | --- |
| `exit-code` | The script's exit code. Empty when the script didn't exit on its own (timeout, cancel or error). |
| `run-id` | The run's id in Embedder. |
| `status` | `succeeded`, `failed`, `timed_out`, `canceled` or `error`. |

The step passes only when the status is `succeeded`. Otherwise it fails with a message that names the exit code, the timeout, the cancel or the bench's error. The job summary shows the status, the bench, the duration, the exit code and a link to the bench's page.

## What the bench does

- Checks out the workflow's commit (`GITHUB_SHA`) in a fresh temporary folder.
- Places the uploaded `files` at their paths in the checkout and checks their size and SHA-256.
- Waits for the board and probes, then holds them until the script exits. While someone else holds them, the step prints `Waiting for hardware:` followed by who has them. Remote users wait while a CI run holds the hardware.
- Runs the script with `bash -eo pipefail` (or `sh -e` when bash isn't installed) on macOS and Linux, and with `pwsh` (or `powershell`) on Windows. The working directory is the checkout.
- Sets `CI=true`, `EMBEDDER_CI=true`, `EMBEDDER_CI_RUN_ID` and the workflow's `GITHUB_REPOSITORY`, `GITHUB_SHA`, `GITHUB_REF`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_WORKFLOW_REF`, `GITHUB_ACTOR` and `GITHUB_EVENT_NAME`.
- Collects the `artifacts`, sends them back and deletes the checkout.

A bench runs one CI run at a time, in order of arrival. While it waits, the step prints its place in the queue. CI runs don't depend on the bench's job settings: a bench with jobs off or paused still takes them.

Cancelling the workflow cancels the run: the bench stops the script and its child processes. If GitHub stops the step before it can cancel, the action's post step cancels the run.

## Dedicated deployments

If your organization uses a dedicated Embedder deployment, set `server` to its backend URL. Your Embedder administrator can give it to you. The action requests the OIDC token for that server's origin, and the deployment accepts only tokens issued for it.

## Limits

- `run`: up to 64 KB. Put longer scripts in the repository and call them.
- `timeout-minutes`: 1 to 360.
- `files`: up to 100 files, each up to 1 GiB, 2 GiB in total.
- `artifacts`: up to 50 globs. The bench sends back up to 200 files, 1 GiB in total.
- Log: Embedder keeps up to 20 MiB of output per run. Later output is dropped and the step says so.
- A run that no bench picks up within 6 hours ends with an error. So does a run whose bench stops responding for 3 minutes.
- Network errors and server errors from Embedder are retried for up to 5 minutes. Other errors, and a server that has no file storage for `files` or `artifacts`, stop the step with Embedder's explanation.

## Security

- **The commit comes from GitHub.** The bench checks out the `sha` and `ref` in GitHub's signed OIDC token for the job, never a value from the action's inputs. The token also names the repository, which Embedder matches by its numeric id, so a renamed repository keeps working and a new repository with an old name doesn't.
- **Only repositories you turn on can use a bench.** The repository must be mapped to a project in the bench's organization, and CI must be on for it on that bench. Anyone who can change a workflow in such a repository can run commands on the bench, so turn CI on only for repositories whose writers you trust with the machine.
- **Fork pull requests get no token.** GitHub doesn't give `pull_request` workflows from forks an OIDC token, so they can't reach your bench. Files you send with `files` run on the bench too: don't send files built from code you don't trust.
- **The script runs as the bench service's user,** with that user's access to the machine and its boards. It doesn't get the bench's Embedder credentials.
- **The run token stays secret.** After creating the run, the action follows and cancels it with a token that works only for that run. The action masks it in the log and never prints it or the OIDC token.

## License

[MIT](LICENSE)
