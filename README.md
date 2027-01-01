# Fjall Deploy Buildkite Plugin

A [Buildkite plugin](https://buildkite.com/docs/plugins) to deploy, destroy, or build [Fjall](https://fjall.io) applications on AWS.

This is a thin shim onto `fjall ci run` — it installs the CLI and delegates. The CLI owns command and flag validation, so an invalid combination (for example `mode` with `command: destroy`) fails with a directional error from `fjall` rather than being silently dropped.

Two properties are the hook's own and never reach the CLI. The hook decides `supersede` before it installs the CLI (see [Skipping a superseded deploy](#skipping-a-superseded-deploy)), and reads `build-record` after the CLI ends (see [Build summary](#build-summary)).

A tier `target` (`organisation`, `platform`, or `account`) runs the tier's own command, such as `fjall org deploy` or `fjall platform deploy`, and accepts only the flags that tier honours (`force`, `verbose`, for `organisation` `no-cascade`, on a deploy `remediate` and `destruction-consent-digest`, and on a destroy, from fjall 45, `if-exists`). From fjall 39.0.12, an `account` or `platform` destroy is refused, because it destroyed every stack in the organisation, and from fjall 40 it removes only that tier's stack. Any app property, or one only an app deploy reads, paired with a tier target is refused at the plugin boundary rather than silently dropped. A `platform` or `account` deploy takes the consent pair from fjall 41, and fjall 40 refuses it there as an unknown option.

From fjall 45, an `account` or `platform` destroy also fails, before it changes anything, when the stack holds the role this job signs in as. That's so in the main Region of an account that wasn't connected with the Quick Create link. Deleting that role would end the job's own access part way. An administrator of the account runs the destroy with AWS keys for another role there.

## Quick Start

A Buildkite pipeline builds every branch unless you limit it. So the `if` line below runs the deploy only on the pipeline's default branch, and never for a pull request or a tag. If production deploys from another branch, make that branch the default in the pipeline's settings and leave the `if` line as it is.

Check the default branch in the pipeline's settings before you rely on this. When the line doesn't match, Buildkite skips the step and the build can still pass, so nothing tells you that it didn't deploy. To check a build, open its deploy step and see that it ran, or run `fjall releases my-app`.

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
```

### Limit what can deploy

The `if` line stops an honest mistake, and only in the deploy step. Any other step of the pipeline can still ask for the deploy token. So these 3 settings are the real guard.

1. **Build only your production branch.** Set it in the pipeline's settings, under its branch filter.
2. **Turn pull request builds and tag builds off.** Buildkite's docs say that pull request builds [ignore the pipeline's branch filter](https://buildkite.com/docs/pipelines/configure/workflows/branch-configuration), and that a [tag's build](https://buildkite.com/docs/pipelines/source-control/github) carries the tag's name as its branch. On GitHub, clear **Build when pull request is opened or updated** and **Build Tags** in the pipeline's GitHub settings.
3. **Give the `FJALL_API_KEY` secret an [access policy](https://buildkite.com/docs/pipelines/security/secrets/buildkite-secrets/access-policies)** that names the pipeline and that branch, such as this one.

```yaml
- pipeline_slug: "my-pipeline"
  build_branch: "main"
```

If your agents export the token from a hook instead, do that only on agents that run nothing but deploys.

If this pipeline also runs your tests, give the deploy a pipeline of its own that builds only your production branch. Protect that branch, so that nothing merges into it until the tests pass and somebody has reviewed it.

All of this goes by the branch name a build carries, and whoever creates a build chooses that name and its commit. So do these 2 things as well.

- **Put the deploy pipeline in a [cluster](https://buildkite.com/docs/pipelines/security/clusters) of its own,** and keep the `FJALL_API_KEY` secret in that cluster. A pipeline in another cluster can't start a deploy or read the secret, unless you add a [rule](https://buildkite.com/docs/pipelines/security/clusters/rules) that lets it. Don't add one for a pipeline that builds other branches.
- **Let only people you'd trust to deploy create builds** on the deploy pipeline.

If the deploy step sets `timeout_in_minutes`, or your pipeline sets a default timeout, make it at least 650, the timeout `fjall ci setup` writes: from fjall 40, a deploy waits out each database engine upgrade, which AWS has held for up to three hours, and that covers two upgrades of the slowest engine with their stacks' deploys. A pipeline's or organisation's Maximum Command Step Timeout lowers a longer step timeout to itself. When a plan's upgrades could wait longer than the step's timeout (`BUILDKITE_TIMEOUT`), the plan warns before anything is upgraded (`database-engine-ci-job-limit`). A job stopped mid-upgrade leaves the upgrade running in RDS, and re-running the deploy waits for it and resumes.

## Agent Architecture

Fjall builds ECS images for `linux/arm64`, the platform its tasks run on, and a container Lambda's image for its `architecture`. Run the deploy step on an agent queue of the architecture those images build for. For arm64 that is a Linux ARM queue on Buildkite-hosted agents, or Graviton instances on self-hosted ones. `fjall ci setup --provider buildkite --queue <name>` writes the queue into the step, and from fjall 40 the command prints the platform it read from the manifest a synth left in the app's `cdk.out`. It names `linux/amd64` only when that manifest lists only x86_64 images, and warns when the app builds both or `cdk.out` holds no current list.

An x86 agent can run an arm64 image's `RUN` steps only under emulation. The default BuildKit image behind Fjall's `fjall` builder ships an emulator (`buildkit-qemu-aarch64`, checked on BuildKit 0.33.1), and BuildKit documents that most builds need no manual QEMU setup. BuildKit also documents emulation as much slower than a native build, and advises against it for compiling. A `RUN` step can still fail when its container mixes binaries for several architectures. BuildKit's documented cure is to register QEMU on the agent, commonly with the `tonistiigi/binfmt` image.

## Authentication

Two credentials are involved: a Fjall deploy token (`FJALL_API_KEY`) and AWS credentials.

### Fjall API Key

The CLI authenticates to Fjall via `FJALL_API_KEY` — an app-scoped `fjall_dk_` deploy token. A deploy token is minted only in a signed in browser session of an owner or admin. Mint one on **Settings → CI/CD Tokens** in the [Fjall dashboard](https://fjall.io), the page whose URL `fjall ci setup` prints. Or, with CLI 40.0.1 or later, run `fjall ci token create --app <app> --target <target> --print` at a terminal. You approve its request in your own browser session, because only the person whose Fjall credential opened a request can approve it. Then the command prints the token there for you to store. Tokens expire after at most 90 days. To rotate, mint a new one the same way and update the secret. Then revoke the old one with `fjall ci token revoke <id>`, because it goes on working until it expires. Store the token as a [Buildkite secret](https://buildkite.com/docs/pipelines/security/secrets) named `FJALL_API_KEY`. Every pipeline in the secret's cluster can read it unless an access policy limits it, so set one as [Limit what can deploy](#limit-what-can-deploy) says. If the environment does not already export `FJALL_API_KEY`, the plugin fetches it from the secret store via `buildkite-agent secret get FJALL_API_KEY`, so you need only store the secret — no `env:` wiring required. Exporting it as an environment variable still works and takes precedence. The plugin reads the secret with the agent's HTTP debug dump turned off, because that dump would write the token to the job log, and where GNU coreutils' `timeout` or `gtimeout` runs on the agent it stops a read that hasn't answered after 60 seconds. On an agent with neither, such as one whose `timeout` is BusyBox's, the read has no time limit and the step's log says so. A secret that can't be read, or that holds an empty value, stops the step before anything is installed.

Either way the plugin hands the token only to the `fjall` command: the Node bootstrap and the CLI's install, which runs no package's install scripts, never see it. That command runs your project's own code. Through fjall 44, that code is handed the token, and Buildkite's own token for the job. From fjall 45 it's handed neither, but that isn't a wall between your build and `fjall`. So deploy only code you've reviewed, and give the token no more access than the deploy needs. A build script that calls `buildkite-agent` fails from fjall 45, so run that command in a step of its own, or in the job's `post-command` hook if it needs files the build made. The plugin leaves `FJALL_API_KEY` in the job's environment as it found it. A token the environment supplies is there for the hooks that run after the plugin, as it was for the hooks before it, however the run ends. A token the plugin fetches from the secret store is never exported, so no later hook sees it; a later hook that needs it can fetch it with `BUILDKITE_AGENT_DEBUG_HTTP=false buildkite-agent secret get FJALL_API_KEY`, which keeps the agent's debug dump from writing it to the job log.

### AWS Credentials

When `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are both set in the step's
environment, the CLI uses them and never reaches the Fjall mint; otherwise it
mints a session from your deploy token. With fjall 39, an application deploy or
destroy on such keys runs in whatever account they belong to, whatever target
`deploy-target` or `environment` picks. A deploy runs in `AWS_REGION` (else
`AWS_DEFAULT_REGION`, else `us-east-2`) unless `region` is set, and a destroy
runs there even when it is. A tier step doesn't check the keys first either. An
account deploy deploys in their account. It refuses only when that account is
the one registered with Fjall as the organisation's management or platform
account, or when Fjall's list of accounts can't be read. An organisation destroy
records its start and reads AWS Organizations in their account, creating an
organisation there if it has none, before it checks the account. An organisation
deploy goes further before that check. It sets up the organisation in their
account, creating member accounts and organisational units, and registers those
accounts with Fjall. A platform deploy refuses keys for another account, but
only after it has recorded its start. From fjall 40, the CLI first confirms they
belong to the account the step acts on. If they don't, fjall 40 refuses the step
before it records or changes anything, and names both accounts and the variables
to unset. If they do, fjall 40 runs an application step in the target's own
region unless `region` is set. Pick one path. An agent or pipeline that exports
AWS keys for other steps should not export them to the deploy step unless they
are the credentials the deploy should use.

#### Option 1: Fjall OIDC (recommended — no AWS setup)

Store `FJALL_API_KEY` and export no AWS credentials. The CLI exchanges your
deploy token with the Fjall API for a short-lived, Fjall-signed web-identity
token, then calls `sts:AssumeRoleWithWebIdentity` against the
`FjallDeploy<orgId>` role Fjall created when you connected your AWS account.
The deploy token _is_ the pipeline's AWS credential.

You need no IAM OIDC provider of your own, no deploy role and no AWS secrets.
An agent's EC2 instance profile plays no part either: the CLI does not read
it, so an agent on EC2 deploys this way like any other.

The session this path mints lasts one hour. From fjall 40, the CLI renews it
through the deploy token before it expires, so a deploy can run past the hour.
Fjall 39 and earlier renew no session on any path, so with them a deploy that
runs longer than an hour fails part-way on this path too.

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
```

Every CI deploy token carries the `deploy:oidc:mint` scope in its base set, so
there is nothing extra to grant.

#### Option 2: AWS OIDC with Assume Role

Use the [aws-assume-role-with-web-identity](https://github.com/buildkite-plugins/aws-assume-role-with-web-identity-buildkite-plugin) plugin to assume a role you create and maintain. It puts the role session's keys in the step's environment, so the Fjall mint is not used:

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - aws-assume-role-with-web-identity#v1.0.0:
          role-arn: arn:aws:iam::123456789012:role/deploy
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
```

The CLI cannot renew a session it reads from the environment, so a deploy that
runs longer than the role session (one that upgrades database engines, for
example) fails when the session expires.

#### Option 3: Environment Variables

Export `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` from an environment hook on agents that run nothing but deploys. Don't name them in the pipeline file or its settings, where people who can read a build could see their values.

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    env:
      AWS_REGION: "us-east-1"
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
```

The CLI cannot renew keys it reads from the environment, so when these are
temporary session keys (they come with `AWS_SESSION_TOKEN`), a deploy that
runs longer than their session (one that upgrades database engines, for
example) fails when they expire.

## Configuration

| Property                     | Required | Default  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | -------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`                    | no       | `deploy` | `deploy`, `destroy`, or `build`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `target`                     | **yes**  | —        | Application name, or one of the tiers `organisation`, `platform` and `account`. App targets run the app, and tier targets run the tier's own command (`fjall org\|platform\|account deploy\|destroy`). From fjall 39.0.12 an `account` or `platform` destroy is refused, and from fjall 40 it removes only that tier's stack. `build` runs on app targets only                                                                                                                                                                                                                                                                                                                           |
| `service`                    | no       | —        | One service (deploy and build only), from fjall 40 by its whole name, ignoring case. Fjall 39 also selects every service whose name ends with it. A deploy narrows to it only with `mode: deploy-only` or `image-tag`. Fjall 40 refuses it on any other deploy, and fjall 39 leaves it unread                                                                                                                                                                                                                                                                                                                                                                                            |
| `mode`                       | no       | `full`   | `full`, `infra-only`, or `deploy-only` (deploy only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `environment`                | no       | —        | Target environment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `deploy-target`              | no       | —        | Deploy to a specific `fjall target list` target, e.g. `production-use1`; maps to `--target` (the credential where), distinct from `environment`. App targets only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `verbose`                    | no       | `false`  | Enable CloudFormation event logging                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `skip-build`                 | no       | `false`  | Skip a static-site or OpenNext build command when its output is already built; never skips a Docker build                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `no-cascade`                 | no       | `false`  | Skip the platform/account cascade around an `organisation` deploy or destroy (rejected for any other target)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `region`                     | no       | —        | Deploy to a specific region within the target's account                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `image-tag`                  | no       | —        | Roll the app's services and container image functions to images already in the app's ECR repository, with no build and no template change. Takes precedence over `mode`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `plan`                       | no       | `false`  | Compute and print the change plan, then stop before any mutation; not with `mode: deploy-only` or `image-tag`, which change no template                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `require-approval`           | no       | `false`  | Refuse to mutate unless the plan is approved; not with `mode: deploy-only` or `image-tag`, which change no template                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `auto-approve`               | no       | `false`  | Approve the computed plan without prompting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `approval-token`             | no       | —        | Resume an approved plan from a prior plan run; not with `mode: deploy-only` or `image-tag`, which change no template                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `build-args`                 | no       | —        | Public build-time args, a list of `KEY=VALUE` strings. The job log shows each key and no value, or only the arg's place in the list when its value is empty or it has no plain key. Never put a secret here                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `build-secrets`              | no       | —        | Build secret refs, a list of `id=ID,ssm=PATH` (or `env=VAR`) strings. Name where the secret is kept, never its value. The job log shows neither                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `remediate`                  | no       | —        | Deploy only. A consent to each destructive change a withheld deploy names, a list of `<name>=<verb>` strings copied from the `--remediate` flags of its rerun hint. See [Outputs](#outputs)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `destruction-consent-digest` | no       | —        | Deploy only, and required with `remediate`. The `ticket digest:` value the withheld deploy printed, so the consents apply only while its destructive changes are unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `cli-version`                | no       | `45`     | Pin the `fjall` CLI version. Defaults to this plugin's compatible major (floats across `45`.x, never crossing into the next major); `auto` derives the major from the app's pinned `@fjall/components-infrastructure`; `latest` installs the release npm's `latest` tag names                                                                                                                                                                                                                                                                                                                                                                                                            |
| `working-directory`          | no       | `.`      | Folder that holds the project's `fjall/` folder, relative to the repository's checkout. `fjall` runs there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `force`                      | no       | `false`  | Deploy: deploy every stack, including those with no detected changes (CloudFormation leaves an unchanged stack as it is). Destroy: bypass the busy-stack guard and destroy while the target's stacks are mid-operation. App destroys skip destruction confirmation in CI regardless; a tier destroy still needs force to pass its non-interactive confirmation                                                                                                                                                                                                                                                                                                                           |
| `force-untracked`            | no       | `false`  | From fjall 42, deploy only, and never with a tier target. Deploy even when fjall.io can't record the release, and exit 0. The step's log still says the deploy went ahead untracked, as it starts and again at its end, so `fjall rollback` can't return to it. Without it, an untracked deploy of an app that builds a container image stops before its build. An untracked `image-tag` deploy stops before it rolls anything, and from fjall 45 every untracked `mode: deploy-only` deploy stops too. Any other untracked deploy exits 5 and fails the step. It passes only a tracked deploy policy fjall.io confirms is optional, never an organisation that requires tracked deploys |
| `if-exists`                  | no       | `false`  | Destroy only. An application takes it from fjall 44.1, and a tier target from fjall 45. Say that the target may already be gone, as in a clean up job. From fjall 45, a destroy that finds no stack fails without it, and still fails with it when a stack is in another Region your organisation uses or one of those Regions couldn't be read                                                                                                                                                                                                                                                                                                                                          |
| `expect-account`             | no       | —        | Destroy only. From fjall 45.1, and never with a tier target. The 12 digit AWS account number the app has to be in, in quotes. The destroy is refused, before anything is deleted, when the target is in any other account. An empty value stops the step before anything is changed, and so does a `-`, which isn't accepted here, so check that the variable it comes from resolves. To go without the check, leave the property out, and the log says that no account was checked                                                                                                                                                                                                      |
| `build-record`               | no       | `false`  | Keep the builder's record of this run's images as a build artifact. It holds build arg values, each Dockerfile's source and each step's log, unmasked, which anyone who can read the build can download. From v30.0.4 to v35 the default is `true`. Needs buildx 0.23.0 or later. A destroy and a tier target keep no record, since they build no image. See [Keeping the build record](#keeping-the-build-record)                                                                                                                                                                                                                                                                       |
| `supersede`                  | no       | —        | Skip this deploy when a newer `main` build of the same pipeline already carries its commit. An object of `after`, `token-secret` and an optional `barriers` list, valid only with `command: deploy` and an application target. See [Skipping a superseded deploy](#skipping-a-superseded-deploy)                                                                                                                                                                                                                                                                                                                                                                                         |

Boolean properties take `true` or `false`. Leave one out for its default, which is `false`, apart from `build-record` before v36. Any other value stops the step before anything is fetched or installed, with an error naming the property: a quoted spelling (`"yes"`, `'True'`, `"0"`), an unquoted number (`1`, `0`), a padded value, or an interpolation that resolves to anything else. An unquoted word reaches the plugin as the YAML parser that read the pipeline makes it. The YAML 1.2 parser that agent v3.138.0's pipeline upload uses turns unquoted `True` and `TRUE` into `true`, and keeps unquoted `yes`, `no`, `on` and `off` as strings, which stop the step. An older agent whose parser reads YAML 1.1 turns those four into booleans, which are accepted. Unquoted `true` and `false` work whatever parses the pipeline, Buildkite itself included for a step defined in its UI.

A property given an empty value stops the step the same way, whatever its type. The plugin cannot tell an interpolation whose variable is unset (`image-tag: "${ROLLBACK_TAG}"`) from a value left blank on purpose, and reading it as the property left out would turn that rollback into a build and deploy. Leave the property out, give it a value, or, for a property without a default, give it `-`, which means none: `service`, `environment`, `deploy-target`, `region`, `image-tag`, `approval-token`, `destruction-consent-digest` and `supersede` read `-` as left out, and `build-args`, `build-secrets` and `remediate` read a single `-` as no list. Every other property refuses `-`, `cli-version` and `working-directory` included. Pass `approval-token` the plan's token as it is, never with a `-` fallback: a plan cancelled before it finished leaves no token to interpolate, and the empty value stops the apply step. Handed `-`, the step runs with no token and could deploy with no reviewed plan, unless it sets `require-approval: true` without `auto-approve: true`. Never give `expect-account` a `-` fallback either. It refuses `-`, because a check that turned itself off when a variable was unset would be worse than none. A release of this plugin from before it took `expect-account` ignores it and checks no account, so don't pin one. The check is on only when the `fjall` command in the job's log has `--expect-account` in it. An interpolation supplies `-` when the variable is unset or empty:

```yaml
image-tag: "${ROLLBACK_TAG:--}"
```

The colon matters: without it, a variable set to an empty string stays empty, which stops the step. `"${ROLLBACK_TAG?}"` instead makes the pipeline upload itself fail while the variable is unset.

A `build-args`, `build-secrets` or `remediate` value that is not a YAML list of non-empty strings is refused too: a single string other than `-` (an empty one included), a list with an empty item, or a map. A `-` item inside a list is refused as flag-shaped.

A property written with no value at all (`image-tag:` with nothing after it) is a YAML null, which agent v3.138.0 cannot pass to a plugin. When a job reaches the agent with one, the agent warns `Error configuring plugin environment` and passes the plugin none of its properties, so the step stops and says to give the option a value or take it out.

Give every property under the plugin in your pipeline file. The plugin stops when the job carries a variable whose name starts with `BUILDKITE_PLUGIN_FJALL_DEPLOY_` for a property the step doesn't give, and names the variable without its value. It stops too on an agent from before February 2021, which doesn't tell the plugin what the step gave. Before this check, such a variable set the property.

The plugin's hook runs itself as a child of the shell the agent sources it into, so it leaves the job's environment and working directory as it found them: the hooks after it, and the step's artifact upload, start in the job's own directory with the job's own environment, `working-directory` moves only the plugin's own run, and a Node the plugin bootstraps is on no later hook's `PATH`. A `BASH_ENV` the job sets is read twice for the hook, once by each of the two shells.

A plan and the approval gate cover a full or `infra-only` deploy. `mode: deploy-only` and `image-tag` change no template, so they have no plan, and a run of either with `plan`, `require-approval` or `approval-token` is refused before anything is deployed. Through CLI 39.0.8 such a run went ahead without either.

## Outputs

The plugin records these as [build metadata](https://buildkite.com/docs/pipelines/build-meta-data). With `supersede` set it writes `fjall-deploy:supersede-step` first and `fjall-deploy:started` just before the run, and the others once the check or the run has decided.

| Meta-data key                 | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fjall-deploy:result`         | `success`, `plan-pending` (exit 2: the run stopped and fails the step — a plan with changes pending approval, one refused at the approval gate, or a run cancelled before it completed, which can follow a partial change), `withheld` (exit 4 on a deploy, v32), `untracked` (exit 5 on a deploy, from fjall 42, for a deploy that went ahead but that fjall.io recorded no release for, which still fails the step), `not-fully-deployed` (exit 6 on an organisation deploy, from fjall 45, where nothing failed but the deploy left an account short, which still fails the step), or `failure`. With `supersede` set, also `superseded` (exit 0, nothing deployed) |
| `fjall-deploy:superseded-by`  | Set only with `superseded`. The number of the newer build whose deploy covers this one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `fjall-deploy:held-by`        | Set only on a build held because the deploy before it did not succeed or has not ended. The number of that build. A held build records no `fjall-deploy:result`. A later retry that deploys leaves it set                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `fjall-deploy:started`        | Set only with `supersede`, to the job's `BUILDKITE_JOB_ID`, just before the CLI runs. A build whose last started attempt ends with no result of its own holds the next marked build ([Holding after a failed deploy](#holding-after-a-failed-deploy)). When it cannot be recorded, or the job has no id, the hook fails the step before the CLI runs                                                                                                                                                                                                                                                                                                                   |
| `fjall-deploy:result-job`     | Set only with `supersede`, to the job's `BUILDKITE_JOB_ID`, just after `fjall-deploy:result`. A result beside a result job that is not the started job was left by an earlier attempt. When a deploy that succeeded cannot record its result or its result job, the hook fails the step, and a retry deploys the commit again and records its result                                                                                                                                                                                                                                                                                                                   |
| `fjall-deploy:supersede-step` | Set only with `supersede`, before the check runs, to the build's `BUILDKITE_BUILD_ID` and the step's `BUILDKITE_STEP_ID` joined by `/`. A second step of the same build that sets `supersede`, or a step with parallelism, then fails before the check, deploying nothing ([Skipping a superseded deploy](#skipping-a-superseded-deploy))                                                                                                                                                                                                                                                                                                                              |
| `fjall-deploy:duration`       | Command duration in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `fjall-deploy:approval-token` | Token from a plan run with pending changes; feed back via `approval-token` within 15 minutes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `fjall-deploy:key-runway`     | Set only on an application target, to the notice's state, one of `pass`, `warn`, `expired`, `never`, `unknown` and `rejected`, or to `unread` when the plugin could not read the notice or make a place for it. A CLI that writes no notice records none, and a failed write records no state and changes nothing else                                                                                                                                                                                                                                                                                                                                                 |

A `superseded` build records no duration. It posts a warning annotation that names the newer build. A held build records no duration either, and posts an error annotation ([Holding after a failed deploy](#holding-after-a-failed-deploy)).

A `plan-pending` result also posts a warning annotation (re-run instructions when the run printed an approval token, otherwise a note that the run stopped before it completed), and the step exits `2`, which fails it, so downstream steps can gate on it. An app step that asked to deploy can stop this way too, and its log says why.

Exit `4` means the CLI withheld the deploy, most often at its destruction consent until a destructive change is consented. The plugin exits `4` on every major, and the step log says why the deploy stopped, and what applied before the stop, if anything did. A destroy that exits `4` records `failure` on every major, with no annotation.

On v31 a deploy's exit `4` records `failure` and posts a warning annotation naming the 2 properties that consent. If the step log prints a rerun hint, deploy again with `remediate` listing each `<name>=<verb>` the hint names and `destruction-consent-digest` set to the ticket's `ticket digest:` value. If it asks for a config change, make it in your own repository and commit it, since the job's checkout is discarded. A Node that fails to start with its own exit `4` gets the same annotation and result.

On every run and every major, v31 included, the plugin hands the CLI `FJALL_CI_WITHHELD_FILE` in place of any the job exports. It names a file in a directory the plugin makes for each run and removes after it. CLI 41.0.0 or later writes a record there when it withholds a deploy, saying why. Plugin v32, published with fjall 41.0.0, reads it. Beside that record v32 records `withheld` and posts the warning annotation the record calls for.

- A destruction stop whose rerun hint names consents asks you to deploy again with `remediate` and `destruction-consent-digest`, as above.
- A destruction stop the CLI can't carry out yet names neither property.
- A stop at a pin remediation applied nothing. If the step log asks for a config change, make it in your own repository and commit it.
- An exit `4` no handler named points at the step log.

A deploy's exit `4` with no record, from a Node that fails to start or a CLI before 41.0.0, records `failure` on v32 and posts no annotation, and the step log says why.

A cancelled run that ended on a failure the cancel didn't cause, such as a call AWS refused or a database a destroy left, records `failure` and exits `1`.

A run that builds images also posts their [build summary](#build-summary) as an info annotation, whatever its result. With `build-record` on, it uploads the builder's record of them as an artifact too.

The plugin hands the CLI `FJALL_CI_NOTICE_FILE` in place of any the job exports. On an application target it names a file for the key's runway, and on a tier target it is empty. With CLI 41.0.0 or later, the plugin posts a warning annotation whose context is `fjall-key-runway-<job id>` for a key inside its last 14 days, one whose expiry the CLI couldn't read, and one the web app refused at sign in, as it refuses an expired key. It records the state of every notice it can read as `fjall-deploy:key-runway`, so a tool that reads build metadata but no annotation can warn too. A notice it can't read, or can't make a place for, is no verdict, never a pass, so it records `unread` and posts a warning annotation of its own. A run that stops before the web app judges its key, such as one the CLI refuses before it signs in, writes no notice, so the step logs no verdict on the key's expiry rather than a pass.

## Build summary

After the CLI ends, whether the run passed, failed or stopped with a plan pending, the plugin posts an info annotation with one table, a row for each image the run built. It reads the `fjall` builder's own history (`docker buildx history`), never the CLI's output, so it works with any `cli-version`. It never changes the step's exit status. Its reads stop after 30 seconds, so it adds little more than that to the step. It needs Docker with buildx 0.21.0 or later on the agent. A destroy posts no summary, and neither does a tier deploy or any other run that built no image.

Each row is one image. Its first cell reads `image 1`, `image 2` and so on in the order the images were built, with the platform the image was built for in brackets, such as `image 1 (linux/arm64)`. No name the pipeline or a Dockerfile chose appears in the summary, because the plugin has no way to mask one. Match a row to a service by the build order in the CLI's log.

The other columns are these.

- **Built**, `native` when the image's platform is the agent's own, `emulated on <platform>` when the agent built it under QEMU on a host of the platform named, and `unknown` when the plugin couldn't tell.
- **Total**, the whole build as the builder timed it. It ends `, failed` for a build that failed and `, cancelled` for one that stopped before it finished, and reads `running` for one still running when the summary read it.
- **Context**, sending the build context to the builder, with its size.
- **Cache lookup**, reading the image's cache from its registry, with what the read found, which is `found`, `none found`, `refused`, `failed` or `not finished`.
- **Cache pull**, the steps the cache served, which includes pulling and unpacking their layers. It also counts time those steps spent waiting, so it is an upper bound.
- **Rebuilt steps**, the steps the cache missed, and any that failed.
- **Cached**, the share of steps the cache served. A `FROM` step, which pulls the base image, is never counted. The cell also counts any step that failed, and any that never finished, such as one BuildKit stopped when another stage failed.
- **Image push**, pushing the image to its registry.
- **Cache export**, writing the cache back to the registry, with the number of layers written.

Each column is a window on the builder's clock. BuildKit runs phases at the same time where it can, so the windows overlap and don't add up to Total.

Below the table, each image lists its 3 slowest rebuilt steps and the first step the cache missed, which rebuilt every step after it in its stage. A step is named by its number and instruction alone, such as `[4/9] COPY`, because BuildKit names a `RUN` step with its build args already filled in. The notes say which images were built under emulation and which agent architecture builds them natively, how each cache lookup went, and how many builds were left out. They also give each image's `docker buildx history logs --builder fjall <ref>` command, which prints its full build log. The builder's history lives on the Docker host of the agent that ran the deploy, so the command works only there, as from a hook of the same job, and a step on another agent finds nothing. The [build record](#keeping-the-build-record), if the run keeps one, is a copy that travels with the build.

The annotation's context is `fjall-build-summary-<job id>`, so each job of a step with `parallelism` or a `matrix` posts its own summary. A retry is a new job, so its summary appears beside the earlier attempt's.

### Keeping the build record

Set `build-record: true` and the plugin keeps the builder's record of the run's images as a build artifact. It's off by default from v36, because of what the record holds. From v30.0.4 to v35 it's on, so set `build-record: false` there to keep none. The artifact is named `fjall-build-record-<8 hex digits>.dockerbuild`. It holds each step's full name, timing and log, which the summary leaves out. Docker Desktop 4.31 or later opens it in its Builds view, through Import builds or `docker buildx history import --file <file>`. It needs buildx 0.23.0 or later, and is written in whatever is left of the 30 seconds once the table's reads are done.

Everything the record holds is unmasked. It holds every build arg's value, both as the build's own argument and inside the name of each `RUN` step that uses it. It holds each Dockerfile's whole source, every instruction as written and as run, with the environment each `RUN` step saw, the image's configuration and each step's log. It also names the absolute paths of the build context and the Dockerfile on the agent. Anyone who can read the build can download its artifacts, which on a public pipeline is anyone, so a reader of the build who can't read the repository gets its Dockerfiles this way. Pass a secret through `build-secrets`, never `build-args`, whether or not you keep the record.

So keep the record only where everybody who can read the build may see all of that. The step's log says what the record holds each time one is uploaded, and so does the build summary when the build has one. If a record already uploaded holds a password or token, replace that first, then delete the artifact. A destroy and a tier target keep none whatever the property says, since they build no image.

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          build-record: true
```

The summary and the record need a plugin release that ships them, so the example above uses the moving major tag. An exact pin of an earlier release posts no summary and keeps no record. So does an agent that cloned the plugin before they shipped, until it next clones the plugin fresh.

## Verifying a Deploy

`fjall-deploy:result` answers "did the step succeed". To confirm what actually shipped, the CLI's read commands work anywhere the same `FJALL_API_KEY` is available (including a follow-up step):

- `fjall deployments list` — your organisation's active and recent deployments: who triggered each, from where, and its current state
- `fjall releases <app>` — the app's recorded releases with their image tags: what is live now, and what a rollback can target
- `fjall status <app>` — the deployed infrastructure's current health

## Serialising Deploys

Fjall serialises deployments that touch the same infrastructure (the deploy slot): an application's deploys queue behind an in-flight deploy of the same application, of its account's infrastructure, or of the organisation, while unrelated applications deploy in parallel. Give every deploy step for the same app a shared concurrency group — the same shape `fjall ci setup` scaffolds — so overlapping builds queue instead of contending for the slot:

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    concurrency_group: "fjall-deploy-my-app"
    concurrency: 1
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
```

Pair this with the pipeline settings **Skip Intermediate Builds: ON** (queued stale deploys collapse to the newest) and **Cancel Intermediate Builds: OFF** (never interrupt an in-flight CloudFormation update).

## Skipping a superseded deploy

Set `supersede` when your pipeline creates a deploy build for each green commit on `main`, so an older build that starts late would only repeat what a newer one deploys. A superseded build records `fjall-deploy:result` as `superseded`, posts a warning annotation naming the newer build, and exits `0` without installing the CLI.

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          supersede:
            after: verify-ci-green
            token-secret: CI_GREEN_API_TOKEN
            barriers:
              - prisma/migrations/
```

`supersede` takes three properties.

- `after`, required. The key of a step that must have passed on the newer build before this one gives way to it, such as a step that checks the commit's CI.
- `token-secret`, required. The name of a [Buildkite secret](https://buildkite.com/docs/pipelines/security/secrets) that holds an API access token with the `read_builds` scope. The hook reads it with `buildkite-agent secret get`, with the agent's HTTP debug dump turned off as for `FJALL_API_KEY`, and hands it to the check on standard input, so the token itself is never a plugin property.
- `barriers`, optional. Paths relative to the repository root. A commit that changes a file at one of these paths, or anything under one that is a directory, is a barrier. Each path is read literally, so `*` and `:!` have no special meaning, and `prisma/mig` does not match `prisma/migrations/`. A path that starts with `-` or `/`, or has a `..` segment, is refused before any secret is read.

An empty `after`, `token-secret` or `barriers` item stops the step before anything is fetched, as an empty property does. So does `barriers` given as a single string, unless it is `-`, which means no barriers.

Set `supersede` on one deploy step per build, since the metadata it writes is the build's. A second step of the same build that sets it fails at its start and deploys nothing, so its result never writes over the first step's. A step with `parallelism` fails the same way, since its jobs can run at once and would each write over the others' result. A retry keeps its step's `BUILDKITE_STEP_ID`, so the first step can still be retried, and a claim that names another build, as a rebuild may carry, reads as unset. A rebuild reads and writes the claim too, so a failed read or write fails a rebuild's step, and a retry of that step runs it again. Two steps that start at the same moment are not caught, so give every deploy step one concurrency group ([Serialising Deploys](#serialising-deploys)). Buildkite documents no variable that tells the jobs of a `matrix` step apart, so the check cannot refuse a second job of one, and `supersede` must not be set on a matrix step.

A build skips only when all of these hold.

- Its creator marked it, by sending `"meta_data": {"fjall-deploy:supersedable": "true"}` in the body of its [create build](https://buildkite.com/docs/apis/rest-api/builds#create-a-build) request. A build started from the dashboard carries no marker, so a hand rollback always deploys.
- It is a build of `main`, among the 100 newest `main` builds of its pipeline, and not a rebuild.
- The newest newer build that can still deploy, or has deployed, has passed its `after` step, and its commit has this build's commit in its first parent history. Such a build is running with `fjall-deploy:result` unset or `success`, or passed with `success`. A result counts only when the attempt that last started a deploy recorded it, and a running build whose last started deploy ended with no result counts no more, since that deploy deployed nothing the check can see. Its `after` step is judged by the job the step last ran. A build that recorded anything else, `superseded` included, will not deploy its commit, so it is passed over. So is a pull request's build that hasn't started a deploy, because the `if` line above skips its deploy step. Without that line, a pull request from a branch named `main` can still deploy, and then both builds do, one after the other. To stop that, add the line. A tag named `main` can't be told apart from a build of `main` here, so keep tag builds off.
- No commit on that newer build's first parent line, from this build's commit up to the newer build's own, is a barrier. A merge commit on that line is judged by its diff against its first parent, which holds the net change of every commit it merged.

Only that one newer build is judged. When it fails either of the last two checks, this build does not skip, rather than looking at an older one, so it never steps over a hand rollback. A build whose own `fjall-deploy:result` already records anything but `superseded` or `success` never skips either, so the retry of a failed deploy never writes `superseded` over the failure. Nor does a build whose own `fjall-deploy:started` is set, since an earlier attempt then started a deploy whose result may be lost.

A commit on the newer build's first parent line is also a barrier when a line of its message starts with `deploy-alone`. That holds whenever `supersede` is set, with or without a `barriers` list. Only the messages of commits on that line are read. So when a merge commit or a squash lands your change on `main`, put the `deploy-alone` line in the message of the commit on `main`, at the very start of a line. The same line in a merged topic commit is not read.

Any doubt about a newer build deploys. A build its creator did not mark deploys the commit it was given, as it would without `supersede`, when the secret cannot be read, a read of the builds list fails or runs past its bound (30 s a read, 120 s in all), git fails, or the clone is still shallow after `git fetch --unshallow`. A marked build that cannot read the secret or the builds list holds instead ([Holding after a failed deploy](#holding-after-a-failed-deploy)). The check prints one line that says whether it skipped, held or deployed, and why. It runs without `FJALL_API_KEY` in its environment.

`supersede` needs a plugin release that ships it, so the example above uses the moving major tag. An exact pin of an earlier release runs a hook that ignores `supersede` and deploys every build, and nothing warns that it did.

An agent keeps the checkout it made for a plugin ref and does not fetch that ref again unless it sets `plugins-always-clone-fresh` (Buildkite's [agent configuration](https://buildkite.com/docs/agent/v3/configuration) docs). So an agent that cloned `v29` before `supersede` shipped runs the older hook, which ignores `supersede` and deploys every build. That is safe, and it ends when the agent next clones the plugin fresh.

## Holding after a failed deploy

A build its creator marked `fjall-deploy:supersedable`, which `supersede` judges, holds when the deploy before it did not succeed. A held build fails its step without installing the CLI, so it deploys nothing over a deploy that failed or stopped partway. It records neither `fjall-deploy:result` nor `fjall-deploy:started`, sets `fjall-deploy:held-by` to the number of the build that held it and posts an error annotation naming that build.

The deploy before a build is the newest older `main` build on the same page of 100 that recorded a deploy. A build that started a deploy carries `fjall-deploy:started`, set to the job that started it. A build that started none deployed nothing when its `fjall-deploy:result` is unset or `superseded`, so the check passes over it, and so a build that held passes the hold on to the next one. A build holds when that deploy recorded anything but `success`, including `plan-pending` and `untracked`, unless the build carries the marker `fjall-deploy:red-cleared` set to that deploy's number, which its creator sends beside `fjall-deploy:supersedable`.

A started deploy's result counts only when `fjall-deploy:result-job` names the job in `fjall-deploy:started`. A retry is a new job, so a result an earlier attempt left never stands for a later one. A deploy whose result write was lost, or that a step timeout, a lost agent or a cancelled job ended first, records no result of its own. Once the job that started it has ended (`passed`, `failed`, `canceled` or `timed_out`), the check reads its result as `unrecorded`, which holds as `failure` does and which `fjall-deploy:red-cleared` can clear. The check reads the builds list with every retried job, so it finds that job after a retry too. When the list does not hold it, the build's own state decides instead, and the build has ended when it is `passed`, `failed`, `canceled`, `skipped` or `not_run`. Until then the deploy may still be running, so the check holds with the result `unfinished`, which names that build in `fjall-deploy:held-by` and which no marker clears.

```json
{
  "meta_data": {
    "fjall-deploy:supersedable": "true",
    "fjall-deploy:red-cleared": "528"
  }
}
```

A marked build that does not skip holds when a newer `main` build on the page has started a deploy or recorded the result of one, since this build's older commit would deploy over it. That newer build may have deployed and then failed a later step, so it is no build to skip for, or deployed past a barrier, or deployed while this build was held and before it was retried. The build posts an error annotation naming the newer build and records no `fjall-deploy:held-by`. To deploy this build's commit anyway, Rebuild it.

A creator sets `fjall-deploy:red-cleared` only once a person has judged that deploy safe to build on. A build with no deploy before it on a page shorter than 100 deploys, since that page holds the pipeline's whole history.

The check judges a skip first, because a skip deploys nothing. A marked build holds on any doubt, as an unmarked one deploys on it. That covers a secret or builds list it cannot read, a deploy before it that lies past the page, and a check that stops without a verdict. The hook reads the marker through `buildkite-agent meta-data get`, so it holds a marked build even when the builds list cannot be read. When that read fails, the build holds on any doubt, and once the builds list is read, the build's own entry there says whether it is marked, so a hand build still deploys.

A rebuild never holds, and a build started from the dashboard carries no marker. To clear a hold, retry the deploy step of the build named in `fjall-deploy:held-by` until it passes, then retry the held step. When the hold names an `unfinished` deploy, wait for that deploy to end, then retry the held step. When it names a `withheld` deploy, read that build's step log. A retry of that build deploys the same commit with the same properties, so it is not the cure. If it prints a rerun hint, set `remediate` and `destruction-consent-digest` on the deploy step as the hint says. If it asks for a config change, make it in your own repository and commit it. Otherwise do what the log says. The change's own marked build holds on the same `withheld` deploy, and a retry of it or of the held build holds again. So deploy the change with a Rebuild of the build that carries it, or with a build started from the dashboard, since neither holds. When several builds hold on one deploy, retry them oldest first. A newer one that deploys first makes each older one skip, or hold as overtaken when a barrier lies between them. A retry that gets past the check removes the error annotation. To deploy over the failed deploy anyway, Rebuild the held build.

The check reads build metadata, a build's state, the state of the job that started a deploy and the state of a newer build's `after` job, never any other job's state. It does not wait for an older build that has not reached its deploy step, such as one stopped at a block step before it, so give every deploy step one concurrency group ([Serialising Deploys](#serialising-deploys)).

An agent that cloned the plugin before the hold shipped runs a hook that never holds, until it next clones the plugin fresh. A deploy run by a hook from before `fjall-deploy:started` shipped records no marker, so when it ended before recording its result, the check passes over it as it did then.

## Examples

One plugin runs every kind of deploy, and its properties choose which. Each row links to a worked example. Each example's `if` line runs it only on the pipeline's default branch, and the [Quick Start](#quick-start) says what to check first.

| Deploy                                                   | Properties                                           | What it does                                                                                                                               | In a fresh checkout                                                                                                                                                                                 |
| -------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Full](#quick-start)                                     | Leave `mode` out, or `mode: full`                    | Deploys the app's stacks, and builds and rolls the checkout's images                                                                       | Runs                                                                                                                                                                                                |
| [Infrastructure only](#infrastructure-only)              | `mode: infra-only`                                   | Deploys the app's stacks, and builds and rolls the checkout's images only when the Compute stack deploys                                   | Runs, unless a static site or OpenNext app has no built output                                                                                                                                      |
| [Code only](#code-only)                                  | `mode: deploy-only`                                  | Builds the app's images and rolls its services and container image functions to them, with no template change                              | From fjall 43, runs when nothing but code has changed since the last full or infrastructure only deploy. Through fjall 42, refused, unless a deploy earlier in the same checkout wrote the assembly |
| [An image already built](#roll-back-to-a-previous-image) | `image-tag`                                          | Rolls the app's services and container image functions to images already in the app's ECR repository, with no build and no template change | Runs, unless the roll reaches a container image function, which needs the assembly                                                                                                                  |
| [One service](#deploy-specific-service)                  | `service`, beside `image-tag` or `mode: deploy-only` | Narrows an `image-tag` roll or a code only deploy to that service                                                                          | As the row it narrows                                                                                                                                                                               |

Leave `mode` out when you set `image-tag`. The roll takes precedence over any `mode`, so `mode: infra-only` beside it deploys no infrastructure.

### Database Migrations

**If anybody has put this app's database back to an earlier time, made a restored copy of it, or undone a migration, by hand or with a tool, don't deploy or roll back yet.** Each can run a migration again, and change or delete your data. Pause this pipeline and anything else that deploys the app, take a snapshot of that database, and [check which migrations would run](https://docs.fjall.io/cli/releases#rollback-and-migrations). If one you don't want is waiting, we know no steps we trust yet for deploying. If you'd like help, email support@fjall.io.

**If anything since the app's last successful full deploy to the same account and region adds or edits a database migration, run a full deploy.** That includes an earlier commit whose deploy failed or never ran, because an image holds every commit before it. A full deploy to staging doesn't count for production. A code only deploy or an `image-tag` roll can put the new code live without running the migration.

**An `image-tag` roll can run database migrations, and rolling back runs the older version's.** Newer migrations stay applied, so the older code then runs against the newer database, and some migration tools fail there. What runs depends on `migrations.mode` in your `infrastructure.ts`.

- **Not set, or `init-container`.** Each new task runs the migrations of the image you roll to before the app starts.
- **`lifecycle-hook` or `post-deploy`.** From fjall 45, the roll runs the migration step of the image you roll to. Before that, it ran the step of the version you were leaving. With `post-deploy`, the step runs once the new code is live. If the migration fails, ECS should put the service back on the version it was running, unless your `infrastructure.ts` turns that off with `circuitBreaker`.

If `migrations.image` names an image outside the app's own repository, the roll runs that image's migrations instead. If you aren't sure which of these your app has, run a full deploy.

### Infrastructure Only

Deploys the stacks that changed, or every stack with `force`, and builds and rolls the checkout's images only when the Compute stack is among them. It never runs a static site's or OpenNext build command. Where the checkout holds no built output, as in a fresh one, it refuses such an app, so deploy that app in full.

```yaml
steps:
  - label: ":construction: Infra"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          mode: infra-only
```

To release the code after the infrastructure, follow that step with a full deploy of the same commit. The infrastructure step has already deployed its template changes, so the full deploy builds and rolls the code. After an infrastructure step, make the app's next deploy to that account and region a full one, in this pipeline or any other. A code only step or an `image-tag` roll after it can put new code live without its database migration, even when the migration came in an earlier commit.

```yaml
steps:
  - label: ":construction: Infra"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          mode: infra-only

  - block: ":raised_hand: Release the code?"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null

  - label: ":rocket: Release"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
```

The block step can't hold the code back when the Compute stack has changed, or when the infrastructure step sets `force`. That step then deploys the Compute stack, which rolls the app's services to the checkout's images before the block. No plugin property holds the code back in that case.

### Code Only

Builds the app's images and rolls its services and container image functions to them. It changes no template and can put new code live without its database migration, so **check first that you don't [need a full deploy](#database-migrations).**

```yaml
steps:
  - label: ":package: Code"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          mode: deploy-only
```

From fjall 45, a code only deploy first installs what `fjall/<app>/package.json` declares, if it's missing, as a full deploy does. Then it synthesises the app itself and compares every stack with the one CloudFormation holds. Fjall 43 and 44 synthesise and compare only in a checkout with no assembly in `fjall/<app>/cdk.out`. Where a deploy in the same checkout wrote one, a code only step through fjall 44 rolls from it and compares nothing. The new code can then go live without a migration, setting or permission it needs. So through fjall 44, run a full deploy there instead.

A deploy that compares refuses before it builds an image in either of these cases.

- **A stack differs, or Fjall can't read it.** Run a full deploy.
- **A service may bring a database migration.** That is a service with a deploy hook, with a container built from the app that another container waits for, or with a task definition Fjall can't read, such as one with a condition in it. Run a full deploy, which runs the migration. Fjall can tell there is no new one, and goes ahead, when it can read the task definitions of the service and its migration, the service connects to 1 relational database, 1 ClickHouse database or 1 of each, each declares `migrations:` with no `versionResolver`, the service doesn't set `schemaGate: false`, and the app's last full deploy ran on `@fjall/components-infrastructure` 43 or later. Any other service like that always needs a full deploy.

It compares with what the last full or infrastructure only deploy recorded, not with the database itself.

**If anybody has put this app's database back to an earlier time, made a restored copy of it, or undone a migration, by hand or with a tool, don't deploy or roll back yet.** Each can run a migration again, and change or delete your data. Pause this pipeline and anything else that deploys the app, take a snapshot of that database, and [check which migrations would run](https://docs.fjall.io/cli/releases#rollback-and-migrations). If one you don't want is waiting, we know no steps we trust yet for deploying. If you'd like help, email support@fjall.io.

An app that puts something into its templates that changes on every commit, such as the commit's SHA, always differs. For such an app, build the image first and roll it with `image-tag`, which compares nothing. The roll doesn't stop for a new database migration, so each time, check first that you don't [need a full deploy](#database-migrations).

The comparison reads what a full deploy's plan reads, so the step's AWS role needs the access a plan uses as well as the image push and the roll.

Through fjall 42, a code only step with no assembly is refused. There, use a full deploy. If no [database migration](#database-migrations) needs one, you can also use `image-tag` with an image already built, which rolls the services the app's Compute stack exports with no assembly. An app with a container image function in the roll needs the assembly for that too, so deploy such an app in full.

```yaml
# Never leave a fixed tag in a pipeline that builds on a push, or each push puts that image back live.
steps:
  - label: ":package: Code"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          image-tag: "app-sha-4f9c2ab0d1e3"
```

### Destroy

This deletes the app from AWS. Give it a pipeline of its own that builds nothing on push, and start it by hand on the default branch. That pipeline can use the deploy token as well, so [limit it the same way](#limit-what-can-deploy). Put it in the deploy pipeline's cluster, add it to the secret's access policy with the same `build_branch`, and let only people you'd trust to deploy create its builds. The block step waits for somebody to agree before anything is deleted.

```yaml
# Only in a pipeline a person starts, never one that builds on a push.
steps:
  - block: ":fire: Delete my-app from AWS?"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null

  - label: ":fire: Destroy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          command: destroy
          target: my-app
          deploy-target: production-use1
          force: true
```

### Deploy Specific Service

`service` narrows an `image-tag` roll, or a code-only deploy, to one service. From fjall 40 it selects the service by its whole name, ignoring case, so `service: worker` rolls `worker`, never `scan-worker`, and a name that matches no service is refused, listing the services there are. Fjall 39 also selects every service whose name ends with the name given, so with it `service: worker` rolls `scan-worker` too. Through fjall 42 a code only deploy needs the assembly a deploy wrote in the step's checkout ([Code Only](#code-only)), so there roll an image already built.

Neither is for a new database migration, so check first that you don't [need a full deploy](#database-migrations). A full deploy covers every service. Before you roll to an older image, read the warnings under [Roll Back to a Previous Image](#roll-back-to-a-previous-image).

```yaml
# Never leave a fixed tag in a pipeline that builds on a push, or each push puts that image back live.
steps:
  - label: ":whale: API"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          service: api
          image-tag: "api-sha-4f9c2ab0d1e3"
```

### Deploy a Tier

A tier `target` routes to the noun-verb tier command. This runs `fjall org deploy --non-interactive --no-cascade` (the organisation root stack without its platform/account cascade):

```yaml
steps:
  - label: ":earth_africa: Organisation"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: organisation
          no-cascade: true
```

### Roll Back to a Previous Image

`image-tag` rolls the app's services and container image functions to images already built, with no build and no template change. Each rolls to its own image with the same tag ending, so `api-sha-4f9c2ab0d1e3` rolls a `worker` service to `worker-sha-4f9c2ab0d1e3`. Each of those images must already be in the app's ECR repository in the target account and region.

The shared ending holds only where the services run the same image, because a tag's ending comes from its image's digest. Where they run different images, the roll is refused and no service rolls. Roll each service in a step of its own instead, with `service` and its own tag (Deploy Specific Service, above).

**If anybody has put this app's database back to an earlier time, made a restored copy of it, or undone a migration, by hand or with a tool, don't deploy or roll back yet.** Each can run a migration again, and change or delete your data. Pause this pipeline and anything else that deploys the app, take a snapshot of that database, and [check which migrations would run](https://docs.fjall.io/cli/releases#rollback-and-migrations). If one you don't want is waiting, we know no steps we trust yet for deploying. If you'd like help, email support@fjall.io.

Even if none of that has happened, a rollback can run a database migration. [Database Migrations](#database-migrations) says which ones a roll runs.

**Start the build on the pipeline's default branch.** From any other branch, Buildkite skips the roll back and the build can still pass, while the bad release stays live. Check that the step ran, since a skipped one has no log and rolled nothing.

Keep this step out of the pipeline that deploys on push, or each push would roll back to the old image. Give it a pipeline of its own that builds nothing on push, limited the same way as the pipeline for a [Destroy](#destroy).

```yaml
# Only in a pipeline a person starts, never one that builds on a push.
steps:
  - label: ":rewind: Roll back"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          image-tag: "api-sha-4f9c2ab0d1e3"
```

Find valid tags with `fjall releases my-app` (each release records the image tags it shipped), from the original deploy's output, or from the app's ECR repository. An image-tag rollback re-pins application code only — it does not revert infrastructure changes or roll back database migrations. An image that has never been live may need a new migration, which a roll isn't for, so check first that you don't [need a full deploy](#database-migrations).

### Pin CLI Version

To pin an exact CLI release, put a version that `npm view fjall versions` lists in place of the placeholder.

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
          cli-version: "<exact version>"
```

### Staging to Production Pipeline

```yaml
steps:
  - label: ":test_tube: Staging"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          environment: staging

  - wait

  - block: ":raised_hand: Deploy to Production?"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null

  - label: ":rocket: Production"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          environment: production
```

To deploy other branches to staging, change the staging step's line to `if: build.pull_request.id == null && build.tag == null`, and add those branches to the pipeline's branch filter and to the secret's access policy. Keep pull request builds and tag builds off. On GitHub, a branch with an open pull request then won't deploy to staging. Do it only if you'd trust everybody who can push to the repository as an administrator. A staging deploy runs that branch's own code beside the token. Fjall refuses a deploy outside a token's limits, but don't count on those limits to keep that code out of your other AWS accounts, production included.

The production step builds what it deploys. `skip-build` would not reuse what staging built: it skips only a static-site or OpenNext build command, never a Docker build.

A step that names only `environment` needs exactly one connected account on that stage. Where a stage has more, name the target with `deploy-target`, as `fjall target list` prints it.

## Installing Your Project's Dependencies

The plugin installs only the `fjall` CLI, and its `command` hook replaces the step's own command, so the step can't install anything before the deploy. When the deploy builds your app, as it does for a Payload or Next.js app that OpenNext builds, the build needs your project's dependencies installed. Install them from a repository `pre-command` hook (`.buildkite/hooks/pre-command`). That hook runs before every job of the pipeline, so limit it to the deploy step and run the install in the folder that holds the lockfile.

```bash
#!/usr/bin/env bash
set -euo pipefail
if [[ "${BUILDKITE_STEP_KEY:-}" == "deploy" ]]; then
  cd path/to/project
  npm ci
fi
```

Use the install your lockfile calls for, such as `corepack enable && pnpm install --frozen-lockfile` or `corepack enable && yarn install --immutable`.

## Caching the CLI Install

The hook installs `cli-version` with `npm install -g` on every run. npm's cache spares the download, and it also decides what is installed: npm checks a package against the integrity its metadata names, reads that metadata from the same cache, and serves a cached copy without asking the registry while the copy's headers call it fresh. Measured on npm 11.17.0 (2026-10-15), metadata and a tarball planted in npm's cache made `npm install -g` install a version the registry never published and run its install script. This hook installs with `--ignore-scripts`, so no install script runs here, but the CLI a planted entry installs is the one the deploy then runs, with `FJALL_API_KEY` in its environment. `--prefer-online` did not stop it: npm asked the registry, which answered the ETags the planted entries carried with 304 Not Modified, and npm kept the planted copies. Whoever can write the cache chooses the CLI your deploy runs, so share it only with builds you would trust to deploy:

- **Self-hosted agents** keep npm's default cache (`~/.npm`) between jobs, so a repeat install of the same version fetches no package again. Every pipeline on the agent shares that cache: an agent that runs untrusted builds should not run deploys, the same rule as for cluster secrets.
- **Buildkite-hosted agents** start each job with an empty home directory, so persist npm's cache with a cache volume. A volume is shared by every build of the pipeline, whatever its branch, and an unnamed volume is the pipeline's default, which every step that declares a cache without a name mounts (Buildkite's [cache volumes](https://buildkite.com/docs/agent/buildkite-hosted/cache-volumes) docs, read 2026-10-15). Mount one only on a deploy pipeline that builds `main` alone with pull-request builds off, as the header of the pipeline `fjall ci setup` writes requires, give it a name of its own, and mount it in the deploy step alone:

```yaml
steps:
  - label: ":rocket: Deploy"
    if: build.branch == pipeline.default_branch && build.pull_request.id == null && build.tag == null
    cache:
      name: fjall-deploy-npm
      paths:
        - "/var/cache/fjall-deploy-npm"
    env:
      NPM_CONFIG_CACHE: "/var/cache/fjall-deploy-npm"
    plugins:
      - fjall-tech/fjall-deploy#v36:
          target: my-app
          deploy-target: production-use1
```

Keep the path absolute and outside the checkout. A service with no `docker.context` builds from its Dockerfile's directory, which for a Dockerfile at the repository root is the whole checkout, and npm writes a new debug log into its cache on every run: a cache inside the checkout would go into every build's context and change it each time, so a `COPY . .` layer and every layer after it would rebuild on every deploy. Cache volumes are best-effort: a job that gets an empty one downloads as before.

## Versioning

Two pins interact, and they move together:

- **The plugin ref** — `fjall-tech/fjall-deploy#v36` is a moving major tag, repointed at the latest 36.x release on each plugin republish; `#v36.0.0` pins an exact release, which keeps the plugin itself the same. The CLI it installs still moves within its major, so pin `cli-version` as well.
- **`cli-version`** — the `fjall` CLI the plugin installs per run; it defaults to the plugin major's compatible CLI major.

Upgrade majors deliberately. A new plugin major either defaults to a new CLI major, or changes the plugin's own contract on the same CLI major, as v30 did: read its entry under [Breaking changes](#breaking-changes) before moving the ref, and when the CLI major changes, move any explicit `cli-version` pin in the same change.

An agent that has cloned the moving major tag keeps that copy. It reaches a newer release on the tag only when it next clones the plugin fresh. An agent that sets `plugins-always-clone-fresh` clones it fresh for every job.

## Breaking changes

### v36.0.0

v36 comes with fjall 45.0.0, and installs CLI 45 by default. A pipeline pinned to `#v35` with no `cli-version` keeps CLI 44 until its owner moves the pin. A pipeline that names the plugin with no version, or `#main`, moves to v36 the next time its agent clones the plugin fresh after v36 is published. A pipeline that sets `cli-version` to a major or an exact version keeps that CLI. On every plugin major, `latest` moves to 45 once npm's `latest` is 45.0.0, and `auto` follows the app's `@fjall/components-infrastructure`.

- **The build record is off by default.** The plugin uploads the builder's record of the run's images only when the step sets `build-record: true`. v35 uploads it unless the step sets `build-record: false`. See [Keeping the build record](#keeping-the-build-record).

Read the fjall 45.0.0 release note before you move, since 45.0.0 has breaking changes of its own. If your app runs ClickHouse on Fjall, its first deploy on 45.0.0 replaces the database's server, so read the top of that note first. These are some of the changes that can stop a pipeline that passes today.

- **A build script that calls `buildkite-agent` or uses the Fjall deploy token.** CLI 45 gives your project's code neither.
- **A destroy that finds no stack.** It fails unless the step sets `if-exists: true`.
- **An untracked `mode: deploy-only` deploy.** It stops, as an untracked deploy that builds an image already does.

Rollback: don't start by pinning `v35`, because it installs CLI 44, which can shorten how long your logs are kept without asking, and AWS then deletes the older ones for good. Follow the steps for going back on the 45.0.0 upgrade page, in their order. The pipeline's owner pins `v35` last, once every app, account and organisation it deploys is back on 44.x. In the same change, they take out a `cli-version` of `45`, a 45 release or `latest`, which overrides the default.

### v35.0.0

v35 comes with fjall 44.0.0, and installs CLI 44 by default. Nothing else about how v35.0.0 runs has changed since the last v34 release. In a later 35.x release, the `fjall` command in the job log shows no build arg's value, no `build-secrets` line and no approval token. A pipeline pinned to `#v34` with no `cli-version` keeps CLI 43 until its owner moves the pin. A pipeline that names the plugin with no version, or `#main`, moves to v35 the next time its agent clones the plugin fresh after v35 is published. A pipeline that sets `cli-version` to a major or an exact version keeps that CLI. On every plugin major, `latest` moves to 44 once npm's `latest` is 44.0.0, and `auto` follows the app's `@fjall/components-infrastructure`.

Read the fjall 44.0.0 release note before you move, since 44.0.0 has breaking changes of its own. If the pipeline deploys an organisation, read that note's first section. A deploy that runs as Fjall's own role now uses your Fjall deploy token to sign in to each member account, so allow the token every account and environment the deploy covers. It no longer goes into an account connected for scans only.

Rollback: first read the rollback lines in the fjall 44.0.0 release note, even if no deploy with 44.0.0 has finished. If you've connected an account to Fjall for scans only, turn off this organisation deploy before you pin `v34`, because 43.0.0 can deploy into that account. Then the pipeline's owner pins the previous major, `v34`, which installs CLI 43 by default. In the same change, they take out a `cli-version` of `44`, a 44 release or `latest`, which overrides the default. If the project's `@fjall/components-infrastructure` is on 44, they pin it to the latest 43.x release.

### v34.0.0

v34 comes with fjall 43.0.0, and installs CLI 43 by default. Nothing else about how the plugin runs has changed since the last v33 release. A pipeline pinned to `#v33` with no `cli-version` keeps CLI 42 until its owner moves the pin. A pipeline that names the plugin with no version, or `#main`, moves to v34 the next time its agent clones the plugin fresh after v34 is published. A pipeline that sets `cli-version` to a major or an exact version keeps that CLI. On every plugin major, `latest` moves to 43 once npm's `latest` is 43.0.0, and `auto` follows the app's `@fjall/components-infrastructure`.

Read the fjall 43.0.0 release note before you move, since 43.0.0 has breaking changes of its own. Some of them stop a deploy with nobody there to approve it, where 42.0.0 went on.

Rollback: the pipeline's owner pins the previous major, `v33`, which installs CLI 42 by default. In the same change, they take out a `cli-version` of `43`, a 43 release or `latest`, which overrides the default. If the project's `@fjall/components-infrastructure` is on 43, they pin it to the latest 42.x release. If the pipeline has already deployed an app, an organisation, a platform or an account with 43.0.0, first read the rollback lines in the fjall 43.0.0 release note for what it uses.

### v33.0.0

v33 is published with fjall 42.0.0, and installs CLI 42 by default. That's its only change from the last v32 release. A pipeline pinned to `#v32` with no `cli-version` keeps CLI 41 until its owner moves the pin. A pipeline that names the plugin with no version, or `#main`, moves to v33 the next time its agent clones the plugin fresh. A pipeline that sets `cli-version` to a major or an exact version keeps that CLI. On every plugin major, `latest` moves to 42 once npm's `latest` is 42.0.0, and `auto` follows the app's `@fjall/components-infrastructure`.

Read the fjall 42.0.0 release note before you move, since 42.0.0 has breaking changes of its own.

Rollback: the pipeline's owner pins the previous major, `v32`, which installs CLI 41 by default. In the same change, they take out `force-untracked`, which CLI 41 refuses, and a `cli-version` of `42`, a 42 release or `latest`, which overrides the default. If the project's `@fjall/components-infrastructure` is on 42, they pin it to the latest 41.x release, since CLI 41 refuses a project built on 42. If the pipeline has already deployed an app, an organisation, a platform or an account with 42.0.0, first read the rollback lines in the fjall 42.0.0 release note for what it uses.

### v32.0.0

v32 is published with fjall 41.0.0, and installs CLI 41 by default. A pipeline pinned to `#v31` keeps v31's results and annotations until its owner moves the pin. A pipeline that names the plugin with no version, or `#main`, moves to v32 when v32 is published. Every v31 release keeps those results and annotations, including any published after this entry was written.

- **A withheld deploy's result:** a deploy the CLI withholds, exit `4`, now records `fjall-deploy:result` as `withheld`, where v31 records `failure`. It does so only beside the withheld record that CLI 41.0.0 or later writes. A pipeline or tool that reads `failure` to catch a deploy that didn't succeed should read `withheld` as well. A marked build holds on a `withheld` deploy before it as it does on `failure`, and its annotation names `remediate` and `destruction-consent-digest`. A destroy that exits `4` still records `failure`.
- **A withheld deploy's warning:** the annotation now follows the CLI's withheld record, and only a destruction stop whose rerun hint names consents names `remediate` and `destruction-consent-digest`. That hint needs CLI 41.0.0 or later. A deploy's exit `4` with no record, from a Node that fails to start or a CLI before 41.0.0, records `failure` and posts no annotation, where v31 posts its consent warning on every deploy exit `4`. So a pipeline that moves to v32 but pins a CLI before 41.0.0 gets neither the `withheld` result nor the warning.
- **The agent's Node:** the plugin now needs Node 22.20.0 or later on 22, or 24.5.0 or later, as CLI 41 does, whatever CLI version the pipeline pins, since older releases bundle an OpenSSL with no post quantum key exchange. On a Linux x64 or arm64 agent with an older Node, the plugin installs its own pinned Node for the step, as v31 does below 22.12.0. On any other agent the step stops and names the Node to install.

Rollback: the pipeline's owner pins the previous major, `v31`, which records `failure` and posts its consent warning for every deploy exit `4`, and whose Node floor is 22.12.0.

### v30.0.0

v30 is a new plugin major, so a pipeline pinned to `#v29` keeps the old behaviour until its owner moves the pin. A pipeline that names the plugin with no version, or `#main`, runs the plugin's `main` branch, which moved to v30 when v30 was published and moves to v31 with the fjall 40 release. v30 installs the same CLI major as v29, 39; v31 carries these changes with the CLI 40 default.

A property given an empty value, and a boolean that is not exactly `true` or `false`, now stops the step at its start, before anything is fetched or installed, with an error naming the property and never repeating the value. Before, an empty value read as the property left out, and a boolean spelled any other way took the false arm: a step asked to plan deployed, an approval gate was dropped, an organisation deploy or destroy cascaded. A property left out takes its default as before, and `-` means none for every property without a default.

- **An empty value of any property:** an interpolation whose variable is unset (`"${ROLLBACK_TAG}"`), or a value left blank on purpose, now stops the step. Leave the property out, give it a value, or, for a property without a default, write `"${ROLLBACK_TAG:--}"`, which a pipeline upload turns into `-` when the variable is unset or empty. Pass `approval-token` the plan's token as it is: with `-`, an apply after a cancelled plan runs with no token and could deploy with no reviewed plan, unless the step sets `require-approval: true` without `auto-approve: true`.
- **A false not written as `false`:** quoted `'False'`, `'no'` or `'0'`; unquoted `0`; a padded value; or an interpolation that resolves to one of these. Unquoted `no`, `off` and `n` too, wherever the pipeline is parsed as YAML 1.2, as agent v3.138.0's upload does; an agent that parses YAML 1.1 hands those three to the plugin as `false`, which it accepts. These read as false, and now stop the step. Write `false`, or leave the property out.
- **A true not written as `true`:** quoted `'True'` or `'yes'`; unquoted `1`; and unquoted `yes`, `on` and `y` where the pipeline is parsed as YAML 1.2. These ran the false arm before. Write `true`, and check what earlier runs did. Unquoted `True` and `TRUE` reach the plugin as `true`.
- **List properties:** `build-args` or `build-secrets` given as a single string other than `-`, including `""` (for example a templated `"${EXTRA}"`); a list with an empty item, including a trailing `- "${OPTIONAL}"` that is unset; or a map. Give a YAML list of non-empty strings, and leave optional items out; a single `-` means no list.
- **`-`:** the plugin refused `-` as flag-shaped. It now reads it as left out for `service`, `environment`, `deploy-target`, `region`, `image-tag` and `approval-token`, and as no list for `build-args` and `build-secrets`, as the GitHub Action does. Every other property refuses it at the start, `cli-version` and `working-directory` included, which handed it to npm as a version and to `cd` as the previous directory.
- **The deploy token in later hooks:** a token the plugin fetches from the secret store is no longer exported, so a post-command or pre-exit hook in the same job never sees it; after a run that succeeded, it used to. A later hook that needs it can fetch it with `buildkite-agent secret get FJALL_API_KEY`. A token the environment supplies is left as the pipeline set it.
  - Amended 28 November 2026. That bare read writes the token to the job log when the job turns on the agent's HTTP debug dump, so fetch it with `BUILDKITE_AGENT_DEBUG_HTTP=false buildkite-agent secret get FJALL_API_KEY`, as the plugin's own reads do.
- **Job variables in the CLI:** the CLI, and with it `infrastructure.ts` and the image build, saw the plugin's own value of any upper-case name but `PATH` and `FJALL_API_KEY` that the plugin set for itself before running the CLI (`REGION`, `ENVIRONMENT`, `IMAGE_TAG`, `TARGET` or `NODE_VERSION`, for example), when the job exported the same name, and its own `PATH` and `FJALL_API_KEY` whenever it set them; and, when the job exported `ARGS`, no `ARGS` at all, nor on a tier target `INCOMPATIBLE`. It now sees each of them but `PATH` and `FJALL_API_KEY`, which the plugin still sets for a Node it bootstraps and a token it fetches, as the job exported it: set the job's variable to the value the CLI should see. The plugin's own names are now lower-case, so a job variable that shares a name the plugin sets outside a function before running the CLI (`target`, `region` or `log_file`, for example) reaches the CLI with the plugin's value, or, for `args`, and on a tier target `incompatible`, not at all.
- **Later hooks and the artifact upload, after a run that succeeds:** they started in `working-directory`, with the Node the plugin bootstrapped, by then removed, first on `PATH`, and with the plugin's own values in any job variable that shares a name with one of the plugin's (`REGION`, `ENVIRONMENT`, `IMAGE_TAG` or `NODE_VERSION`, for example). They now start in the job's own directory with the job's own environment, as they did after a run that failed: the plugin's hook runs itself as a child of the shell the agent sources it into, which also reads a `BASH_ENV` the job sets a second time. Give `artifact_paths`, and any path a later hook reads, from the checkout directory.
- **The Node download:** on an agent whose Node is below the plugin's floor (see [Requirements](#requirements)), the plugin downloads Node from nodejs.org, and that download no longer waits however long it takes: an attempt is cut at ten minutes, or after a minute below 1 KB/s, and no new attempt starts after five minutes. The tarball is about 30 MB, so an agent that cannot fetch it at about 50 KB/s now fails the step, where v29 finished late. Install a Node at or above the floor on such an agent.
- **The CLI install:** the CLI now installs with `--ignore-scripts`. On an agent whose npm configuration omits optional dependencies (`omit=optional`), esbuild's install script used to fetch its binary; now the CLI fails the first time it needs esbuild. Let npm install optional dependencies.

Rollback: the pipeline's owner pins the previous major, `v29`, which keeps the old behaviour.

## Troubleshooting

### Blocked deploy slot

> Blocked: Jane has been deploying my-app from CI since 03/08/2026, 14:02:11 (deployment cmd0a1b2c…). View progress in the Fjall dashboard: …

Fjall serialises deployments that touch the same infrastructure. An application deploy or destroy that starts while a conflicting deployment is in flight — the same application, its account's infrastructure, or the organisation — first queues behind it: the step re-claims the slot every 30 seconds for up to 20 minutes, logging who holds it, and only then fails with the message above. Tier targets (`organisation`, `platform`, `account`) route to the noun-verb commands and are not queued: they fail immediately on a held slot. Wait for the active deployment to finish (or cancel it from the dashboard), then retry. `fjall deployments list` shows your organisation's active deployments. Prevent the contention with a concurrency group ([Serialising Deploys](#serialising-deploys)).

### "This deployment requires a newer fjall CLI"

The Fjall API refuses deploys from a CLI older than the app's engine floor. The refusal suggests `npm install -g fjall@latest` — correct for a workstation, wrong here: the plugin installs the CLI per run from `cli-version`, so upgrading the agent's global CLI changes nothing. Fix it in the pipeline instead:

- bump `cli-version` to the required major (or a newer exact version), or
- set `cli-version: auto` to derive the major from the app's pinned `@fjall/components-infrastructure`, or
- move to a newer plugin major (each plugin major defaults `cli-version` to its compatible CLI major).

### Authentication failures

Two different credentials can fail — the error tells you which:

- **Fjall API errors** (401/403 from the Fjall API) mean `FJALL_API_KEY` is missing, expired, or revoked. Deploy tokens live at most 90 days. Mint a replacement in the dashboard (**Settings → CI/CD Tokens**), or with `fjall ci token create --print`, and update the Buildkite secret.
- **AWS SDK errors** (`ExpiredToken`, `AccessDenied`, credential-chain failures naming AWS services) mean the build environment's AWS credentials are wrong — see [Authentication](#authentication).

### `docker: command not found`

A deploy that builds a container image needs Docker, running, with the buildx plugin, and so does every `build`. With CLI 40 or later, a deploy checks for them once it knows it will build an image, before it changes a stack, and a deploy that builds none (a static site's, an OpenNext app's, an `image-tag` deploy, or a `mode: infra-only` deploy that does not deploy its Compute stack, because that stack did not change and `force` is not set) never checks. An image that CDK builds as an asset, whether the app's own CDK code declares it or hands it to a Fjall construct (a scheduled task's `image` given as `ContainerImage.fromAsset(...)`), is built by CDK when its stack deploys, and the check does not cover it. On the 39.x CLI, every application deploy checks for buildx before it starts, whatever the app builds, unless it sets `mode: infra-only` or `skip-build`. That check passes while Docker is stopped, and `skip-build` skips only a static-site or OpenNext build command, so on an agent that cannot build, a container app's full deploy that gets past the check fails at the image build, after the stacks before Compute have deployed. Install Docker with the buildx plugin on self-hosted agents that build images.

### No build summary, or only part of one

When the [build summary](#build-summary) can't show everything, the step log says why in one line. The causes and their cures are these.

- **Docker isn't on the agent's `PATH`.** No summary is posted. An agent that builds images needs Docker with buildx anyway ([`docker: command not found`](#docker-command-not-found)).
- **buildx is older than 0.21.0.** There's no table, because the plugin can't read that buildx's build history. Upgrade buildx on the agent to 0.21.0 or later.
- **buildx is older than 0.23.0 and `build-record` is on.** The table appears, but there's no record. Upgrade buildx on the agent to 0.23.0 or later.
- **No image build was found.** The run built no image, as a static site, an `image-tag` roll and an `infra-only` deploy that doesn't deploy its Compute stack don't. If the run did build one, the clock of the agent's Docker host may run more than 5 seconds behind the agent's own, so its builds look older than the run. Correct that clock.
- **Some builds were left out.** The summary keeps a build only when its context lies inside the step's checkout, so another job's build on a shared builder is counted and left out. If a build of this run was left out, check that its service's Docker context lies inside the repository.
- **More than 20 images were built.** The table shows the first 20 in build order and counts the rest.
- **The 30 seconds ran out.** The table shows the images read in time and counts the rest, and the record, which is written last, may be missing. Read the rest with `docker buildx history ls --builder fjall` on the agent's Docker host.
- **Total reads `running` or ends `, cancelled`.** The build hadn't finished when the summary read it, or it stopped before it finished, as when the run was cancelled or another image's build failed. The step log above the summary says why the run stopped.
- **An image was built under emulation.** Its `RUN` steps ran under QEMU, which is much slower than a native build. Run the step on an agent of the image's architecture ([Agent Architecture](#agent-architecture)).
- **Cache lookup reads `none found`.** The registry held no cache for the image, as on a first build or after the cache expired. This build writes one, and the next build reads it. `refused` means the registry denied the read, and `failed` means the read failed another way. For either, run the image's `docker buildx history logs` command from the notes on the agent's Docker host, or read the step logs in the build record if the run kept one, to see the registry's answer. `not finished` means the build stopped before the lookup ended.
- **The summary isn't annotated, since the job has no `BUILDKITE_JOB_ID`.** That variable names the annotation, and Buildkite sets it for each job, so check that nothing in the step's `env` or a hook clears it.
- **The build summary module exited with a status other than 0, or the build record isn't uploaded because of its name.** Either one is a fault in the plugin. Report it to Fjall with the step's log. Whatever summary the module wrote is still posted.

## Requirements

- Node.js 22.20.0 or later on 22, or 24.5.0 or later, from v32. v31's floor is 22.12.0. If the agent's node is below the floor (or absent), the plugin bootstraps a pinned Node build from nodejs.org, SHA-256-verified before use (a Linux x64 or arm64 agent with `curl` and `tar` is required for the bootstrap path; a download that stalls is cut and retried, and fails rather than holding the step)
- npm
- Docker with buildx — every `build`, and every application deploy that builds a container image; on the 39.x CLI, every application deploy without `mode: infra-only` or `skip-build` checks for buildx before it starts, whatever the app builds (see [`docker: command not found`](#docker-command-not-found))
- buildx 0.21.0 or later for the [build summary](#build-summary), and 0.23.0 or later for `build-record`. With an older buildx the deploy runs as before, and the step log says what the summary left out
- A Fjall deploy token (`FJALL_API_KEY`), which is also the deploy's AWS credential unless the step's environment carries AWS keys — see [Authentication](#authentication)

## Running Tests

```bash
docker compose run --rm tests
```

## License

MIT
