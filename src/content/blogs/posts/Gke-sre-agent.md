---
title: "Production-Safe GKE SRE Agent on GCP with Antigravity SDK"
description: "Build a production-safe GKE SRE agent using ADK, Antigravity SDK and GCP MCP servers."
images:
  - "https://images.seifbassem.com/images/Posts/gke-sre-agent/banner.png"
date: 2026-12-15 12:00:00 +0200
tags: ["GCP", "AI", "GKE", "Agents", "ADK", "Antigravity"]
categories: ["posts"]
draft: true
---

I'm seeing lots of enterprises leveraging agentic systems to build Site Reliability Engineering (SRE) agents that anticipate issues, reduce downtime, and empower their teams with actionable insights instead of spending hours sifting through logs. LLMs excel at reasoning over large volumes of logs and telemetry, making this a natural fit.

In this post, I will walk you through an example of how you can stitch together different components to build an SRE agent that finds issues in your Google Kubernetes Engine (GKE) clusters, diagnoses the root cause, writes a fix, and safely rolls it out with human approval.

<!--more-->

We will break the SRE agent into five layers to showcase how you can build it yourself:

- **Layer 1 (Signals & Trigger):** Configuring GKE observability to properly monitor our clusters and using Pub/Sub to trigger our agent whenever there is a signal worth investigating.
- **Layer 2 (Read-Only Eyes):** Connecting an agent to **Google-managed remote Model Context Protocol (MCP) servers** (GKE, Cloud Logging, Cloud Monitoring, Cloud Trace, and read-only GitHub) with least-privilege IAM and tool filtering.
- **Layer 3 (Structured Diagnosis):** Building an **Agent Development Kit (ADK)** agent hosted on **Agent Runtime** to do the reasoning and pinpoint the root cause.
- **Layer 4 (Sandboxed Hands):** Using the **Antigravity SDK** on **Cloud Run jobs**, giving the agent an isolated environment to edit and validate code safely.
- **Layer 5 (GitOps Safety Net):** Letting **Cloud Build** and **Cloud Deploy** canary verification act as the final gatekeeper to safely roll out the fix across our clusters.

To keep each layer concrete, we will use a classic multi-service incident as the example: a `frontend` service calling an `inventory` service on **GKE Autopilot**.

A new feature slows `inventory` down (`~50 ms` to `~300 ms`), while a `frontend` timeout (`250 ms`, `5` retries, `0 ms` backoff) triggers a `6×` retry storm. Neither change fails unit tests on its own, and fixing it requires editing config, retry code, tests, and a runbook together.

To visualize the full loop in one place, I vibe-coded a small local dashboard that tracks events from injecting a faulty update to rolling out a fix across both GKE clusters:

![Healthy two-cluster GKE Autopilot fleet baseline at 0.0% failing](https://images.seifbassem.com/images/Posts/gke-sre-agent/01-healthy-fleet-baseline.png)

---

## The Composable Architecture Pattern

Before diving into code, let's look at the high-level Google Cloud architecture across three operational zones (**Fleet & Signals**, **Diagnose, then Fix**, and **Safe Delivery**):

![High-level Google Cloud architecture for a production-safe SRE agent](https://images.seifbassem.com/images/Posts/gke-sre-agent/gcp-reference-architecture.png)

> **NOTE:** The reference topology above also includes **Policy Controller** for admission-time manifest guardrails on GKE. You can add it as an extra cluster-side safety net alongside `kubeconform` in CI.

Why split the workflow across so many components instead of running one agent inside the cluster? Because each boundary removes a specific failure mode:

| Layer | Technology | Engineering Problem Solved | Why Use It Here |
| :--- | :--- | :--- | :--- |
| **1. Signals & Trigger** | Managed Prometheus, Cloud Logging, Cloud Trace, Pub/Sub, Cloud Run | Giving the agent correlated data and deduplicated triggers | Prevents alert storms from spawning parallel agent runs |
| **2. Read-Only Eyes** | Google-managed remote MCP servers + IAM | Querying GKE and telemetry without writing custom APIs | Standard MCP traffic restricted by IAM viewer roles |
| **3. Diagnosis Loop** | ADK + `gemini-3.8-flash` on **Agent Runtime** | Turning messy telemetry into a structured root-cause analysis | Runs outside the GKE fleet, so a broken cluster cannot kill its healing service |
| **4. Sandboxed Hands** | **Antigravity SDK** on **Cloud Run jobs** | Making multi-file repo fixes safely under team conventions | Ephemeral per-incident container with policies, OS sandbox, and no GKE roles |
| **5. Delivery Safety Net** | Cloud Build + Artifact Registry + **Cloud Deploy** | Proving the fix in production and rolling back bad changes | Enforces human review, canary-vs-stable checks, and deterministic rollback |

---

## Layer 1: Making Your Workload Legible to an Agent

An SRE agent is only as accurate as the telemetry it can correlate. If your metrics, logs, and traces live in disconnected silos, the model wastes tool calls and guesses at symptoms instead of root causes.

We will configure the following three connected signals:

- **Metrics (Managed Service for Prometheus):** Track error rates, latency, retries, and saturation so the agent can prove *why* a service is failing, rather than only seeing 5xx spikes.
- **Structured logs (Cloud Logging):** Write JSON logs that include the trace ID, letting the agent jump straight from an error line to the full request path.
- **Traces (Cloud Trace):** Export OpenTelemetry spans (using Workload Identity Federation instead of static keys) so the agent can see retries and slowdowns across services.

To kick off an investigation cleanly, we will define **one fleet-wide Cloud Monitoring alert** instead of alerting per cluster, and send it to a **Pub/Sub** topic. Pub/Sub pushes the event to a lightweight **Cloud Run** intake service, which deduplicates repeat alerts so one outage never spawns parallel fix jobs.

We will trigger the faulty code change to start failing the service on both clusters.

![Retry storm detected across both GKE clusters with 5x call amplification and 503 rejections](https://images.seifbassem.com/images/Posts/gke-sre-agent/02-retry-storm-detected.png)

Once the frontend 5xx ratio crosses 5%, the fleet-wide Cloud Monitoring alert fires and publishes an event to Pub/Sub:

![Cloud Monitoring critical alert firing when frontend 5xx ratio exceeds 5 percent](https://images.seifbassem.com/images/Posts/gke-sre-agent/03-cloud-monitoring-alert.png)

---

## Layer 2: Giving the Agent Read-Only Eyes with MCP

Instead of maintaining dozens of wrapper functions around the Kubernetes API, Cloud Logging, PromQL, and Trace SDKs, we will use **Google-managed remote MCP servers** to securely provide our agent with the necessary information.

Your agent connects over Streamable HTTP using its own service account's OAuth token:

| MCP Server | Endpoint | Recommended Tool Allowlist | Why Narrow the Allowlist? |
| :--- | :--- | :--- | :--- |
| **GKE (read-only)** | `https://container.googleapis.com/mcp/read-only` | `get_k8s_resource`, `describe_k8s_resource`, `get_k8s_logs`, `list_k8s_events`, `get_k8s_rollout_status`, `list_clusters` | Keeps the model focused on workload state instead of node-pool admin tools |
| **Cloud Logging** | `https://logging.googleapis.com/mcp` | `list_log_entries` | One query tool is enough for filtered JSON log lookups |
| **Cloud Monitoring** | `https://monitoring.googleapis.com/mcp` | `query_range`, `list_timeseries`, `list_alerts` | Lets the agent run PromQL directly against Managed Prometheus |
| **Cloud Trace** | `https://cloudtrace.googleapis.com/mcp` | `list_traces`, `get_trace` | Confirms per-attempt retry amplification and upstream queueing |
| **GitHub (read-only)** | `https://api.githubcopilot.com/mcp/readonly` | `get_file_contents` | GitHub exposes dozens of tools; keeping just one shrinks the prompt to what the agent needs to read repo code |

### Permissions and Tool Filters

We enforce read-only access in two independent places:

1. **Least-privilege IAM:** Grant the diagnosis agent's service account `roles/mcp.toolUser` plus read-only viewer roles (`container.clusterViewer`, `container.viewer`, `logging.viewer`, `monitoring.viewer`, `cloudtrace.user`). Zero write roles, enforced server-side by Google Cloud.
2. **Explicit per-server tool allowlists:** In ADK, attach a `tool_filter` to each `McpToolset` so the model only sees the exact read-only tools you approved (default-deny, smaller prompts, better tool selection):

```python
def is_allowed(tool, _ctx=None):
    return tool.name in ALLOWED_TOOLS[server]

def auth_headers(_ctx):
    return {"Authorization": f"Bearer {_token()}"}

McpToolset(
    connection_params=StreamableHTTPConnectionParams(url=url),
    tool_filter=is_allowed,
    header_provider=auth_headers,
)
```

> **NOTE:** In enterprise environments, you would usually leverage **Agent Gateway** to centrally govern agents' access to MCP servers and tools.

In action, the diagnosis agent fans out across all five read-only MCP servers to gather cluster state, metrics, logs, traces, and repository files:

![Read-only MCP server call counts across GKE, Monitoring, Logging, Trace, and GitHub](https://images.seifbassem.com/images/Posts/gke-sre-agent/04-mcp-servers-diagnosis-calls.png)

Drilling into **Cloud Monitoring MCP** shows the exact PromQL queries, durations, and result summaries it ran:

![Cloud Monitoring MCP tool calls showing live PromQL queries, timings, and result summaries](https://images.seifbassem.com/images/Posts/gke-sre-agent/05-cloud-monitoring-mcp-drawer.png)

---

## Layer 3: Structuring the Diagnosis Loop (ADK on Agent Runtime)

Once the agent has read-only eyes, how do we stop it from getting lost in logs or returning vague hypotheses that our automation cannot parse?

Three design choices keep the **ADK** investigation loop reliable:

- **Package troubleshooting playbooks as Agent Skills:** Give the agent a repeatable SRE investigation method (symptoms, upstream vs. downstream latency, retry amplification, ConfigMaps and repo files, systemic root cause). For a single scenario, a short checklist in the system instruction is enough; once you cover multiple failure types in a production environment, package each runbook as a versioned **Agent Skill** loaded on demand so the base prompt stays small and teams maintain playbooks in Git.
- **Return a strict JSON contract:** Instead of free-form text, emit a validated JSON payload (`root_cause`, `evidence` with exact queries, `proposed_change`, `confidence`). That lets the intake service gate on a confidence threshold (e.g. `>= 0.7`) before triggering any fix.
- **Keep tool outputs bounded:** Raw logs and PromQL can easily blow past the context window. We will narrow time windows (like `30m`) in the prompt and truncate oversized tool responses using an ADK `after_tool_callback`.

```python
investigator = LlmAgent(
    name="investigator",
    model=Gemini(model="gemini-3.8-flash", client_kwargs={"location": "global"}),
    instruction=INVESTIGATOR_INSTRUCTION,
    tools=mcp_toolsets(),
    after_tool_callback=truncate_tool_result,
)
```

Host this agent on **Agent Runtime** rather than inside your GKE clusters. A separate managed runtime gives you scalability, built-in tracing and a dedicated agent identity, and guarantees a failing cluster cannot take its own investigator down with it.

Once the investigation finishes, the agent returns a high-confidence root cause backed by exact metrics:

![Structured SRE diagnosis showing 100 percent confidence root cause and supporting metrics evidence](https://images.seifbassem.com/images/Posts/gke-sre-agent/06-diagnosis-root-cause.png)

On **Agent Runtime**, every reasoning step and MCP tool call is captured in a single trace (90 spans in ~2.5 minutes):

![Agent Runtime trace view showing the 90-span diagnosis run with Gemini and MCP tool calls](https://images.seifbassem.com/images/Posts/gke-sre-agent/07-agent-runtime-trace.png)

---

## Layer 4: Giving the Agent Safe Hands (Antigravity SDK on Cloud Run Jobs)

Once the intake service validates the structured diagnosis JSON, it launches an ephemeral **Cloud Run job** to write the fix.

Why use the **Antigravity SDK** here instead of an ADK agent with a code-execution tool? Code execution is built to run isolated snippets in a scratchpad. It has no repository checkout, structured file-editing tools, or allowlisted shell. The Antigravity SDK runs the same coding harness engineers use in the **Antigravity IDE**, headlessly inside a container, with programmatic policies and hooks.

### Encoding Team Conventions with `SKILL.md`

Every engineering team has unwritten rules that a generic LLM will violate. In our running example, a naive agent might "fix" the retry storm by disabling the new recommendations feature or bumping a single timeout.

By loading an agent skill (`app/.agents/skills/k8s-change/SKILL.md`), the coding agent inherits the exact same checklist humans follow.

### Four Independent Guardrails Around the Coding Agent

Because this agent edits code and runs shell commands, defense in depth matters most here. I recommend stacking four separate controls:

1. **Deny-by-default SDK policy:** Start with `deny("*")`, allow reads, restrict edits to application code and config (blocking CI/CD pipelines, skills, and validation scripts).
2. **Allowlisted command gate:** Permit only validation commands (`pytest`, `kustomize`, `kubeconform`, read-only `git`) and reject shell chaining, `kubectl`, `gcloud`, `curl`, and `git push`, logging every refusal for auditability.
3. **OS-level sandbox:** Run even *allowed* commands inside the SDK's OS sandbox (`RunCommandConfig(enable_sandbox=True)`), which blocks all network egress and restricts filesystem visibility to the repo checkout and its test tools.
4. **Harness-owned push rights:** Keep the GitHub token out of the agent's environment. The harness clones the repo, strips credentials, runs the agent, re-validates the diff, and opens the pull request.

```python
policies = [deny("*")]
policies += [allow(t) for t in READ_TOOLS]
policies += [ask_user(t, handler=make_edit_handler(repo, denials)) for t in EDIT_TOOLS]
policies.append(ask_user("run_command", handler=make_command_handler(repo, denials)))

sandbox_caps = {
    "run_command_config": RunCommandConfig(enable_sandbox=True)
}
```

When the agent tries to inspect a live pod mid-incident, the gate stops it cleanly:

```text
'kubectl get' is denied: the fix worker has no cluster access; changes reach the clusters only through Git and Cloud Deploy
```

The agent adapts and finishes the fix from the repository files alone. Meanwhile, the Cloud Run job's service account holds zero GKE roles, so even a sandbox escape could not touch a cluster.

Here is the command gate in action during a live run, denying an unallowlisted `git grep` while allowing repo history checks and file edits:

![Antigravity fix worker command gate denying an unapproved command while allowing repo edits](https://images.seifbassem.com/images/Posts/gke-sre-agent/08-fix-worker-policy-denial.png)

After editing the files, the agent runs the allowlisted validation suite (`validate.sh`, `pytest`, and `kustomize | kubeconform`):

![Antigravity fix worker running allowlisted validation commands including pytest and kubeconform](https://images.seifbassem.com/images/Posts/gke-sre-agent/09-fix-worker-validation-commands.png)

Once the agent finishes, the outer harness independently re-runs all four checks, drops any stray files outside allowed paths, and opens the pull request with the diff:

![Outer harness re-running all four validation checks, filtering stray files, and opening the PR with the config diff](https://images.seifbassem.com/images/Posts/gke-sre-agent/10-harness-revalidation-and-diff.png)

The resulting GitHub pull request includes the diagnosis, evidence, changed files, and `automated-fix` label ready for human review:

![GitHub pull request opened by the harness with the automated-fix label, four changed files, and SRE diagnosis](https://images.seifbassem.com/images/Posts/gke-sre-agent/11-github-pr-diagnosis.png)

---

## Layer 5: Keeping Humans and Production in Control (Cloud Build & Cloud Deploy)

Once the harness opens a pull request, standard GitOps takes over:

1. **Automated PR gate:** A **Cloud Build** trigger runs `scripts/validate.sh` (unit tests plus `kustomize build | kubeconform` manifest validation) on every pull request.
2. **Human approval:** An engineer reviews the root cause, evidence, policy denial log, and diff, then merges.
3. **Progressive rollout:** On merge to `main`, Cloud Build builds container images to **Artifact Registry** and creates a **Cloud Deploy** release across the fleet.

Here is the pipeline pattern for the multi-cluster recovery:

```yaml
serialPipeline:
  stages:
    - targetId: cluster-a
      profiles: [cluster-a]
      strategy:
        canary:
          runtimeConfig:
            kubernetes:
              serviceNetworking:
                service: frontend
                deployment: frontend
                podSelectorLabel: app.kubernetes.io/name
          customCanaryDeployment:
            phaseConfigs:
              - phaseId: canary-50
                percentage: 50
                verify: true
              - phaseId: stable
                percentage: 100
                verify: false
    - targetId: cluster-b
      profiles: [cluster-b]
      strategy:
        standard:
          verify: true
```

To make the rollout hands-free after a human merges the PR, pair this pipeline with three **Cloud Deploy automations**:

- **Advance the canary (`advanceRolloutRule`):** Moves `cluster-a` from `50%` canary to `100%` stable as soon as verification passes.
- **Promote across the fleet (`promoteReleaseRule`):** Automatically promotes the release from `cluster-a` to `cluster-b` once `cluster-a` succeeds.
- **Roll back on failure (`repairRolloutRule`):** Reverts a cluster to the previous healthy release if any `verify` job fails.

After a human merges the PR, **Cloud Deploy** starts with a 50% canary on `cluster-a`:

![Cloud Deploy pipeline rolling out canary-50 on cluster A](https://images.seifbassem.com/images/Posts/gke-sre-agent/13-cloud-deploy-canary-cluster-a.png)

Once `cluster-a` passes verification and reaches 100%, the promotion automation rolls the release out to `cluster-b`:

![Cloud Deploy automatically promoting the verified release from cluster A to cluster B](https://images.seifbassem.com/images/Posts/gke-sre-agent/14-cloud-deploy-promote-cluster-b.png)

Within a few minutes, both clusters are live and green (`6m 35s` total rollout time):

![Cloud Deploy delivery pipeline showing both clusters green with 0 percent failure rate](https://images.seifbassem.com/images/Posts/gke-sre-agent/16-cloud-deploy-both-clusters-green.png)

![Rollout summary showing Cloud Build, canary-50, stable on cluster A, and cluster B all succeeding](https://images.seifbassem.com/images/Posts/gke-sre-agent/17-rollout-complete-summary.png)

Back on the fleet view, both clusters drop from 100% failing back to `0.0%`:

![GKE fleet fully recovered to 0.0 percent failing across both clusters](https://images.seifbassem.com/images/Posts/gke-sre-agent/18-fleet-recovered.png)

---

## Putting It Together: Trust & Security Boundaries

Now that we have walked through all five layers, notice how every handoff crosses one clear trust boundary (**Read via MCP** on top, **Write via Git** on the bottom):

![Trust boundary and numbered flow for a production-safe SRE agent](https://images.seifbassem.com/images/Posts/gke-sre-agent/sre-agent-architecture.png)

Across that flow, each service account holds only the permissions required for its single role:

| Identity | Access Granted | Explicitly Denied / Isolated |
| :--- | :--- | :--- |
| **Diagnosis Agent** (Agent Runtime) | `roles/mcp.toolUser`, viewer roles on GKE, Logging, Monitoring, Trace; `aiplatform.user` | Zero write roles; explicit ADK `tool_filter` allowlists per MCP server |
| **Intake Service** (Cloud Run) | `run.developer`, `aiplatform.user`, `iam.serviceAccountUser` on the fix job | No GKE access, no GitHub token |
| **Fix Worker** (Cloud Run job) | `aiplatform.user`, `logging.logWriter`, Secret Manager (outer harness only) | Zero GKE roles; agent never sees token; `deny("*")` policy; OS sandbox (no network) |
| **Delivery SA** (Cloud Deploy) | `clouddeploy.jobRunner`, `clouddeploy.operator`, `container.developer` | Only triggered after a human merges a validated PR to `main` |

> **NOTE:** For enterprise fleets running many agents on **Agent Runtime**, you can upgrade the diagnosis agent from a standard IAM service account to a SPIFFE-backed **Agent Identity** paired with **Agent Gateway** for centralized per-agent governance.

---

## Conclusion

The real engineering challenge in building an SRE agent is not getting an LLM to read logs or edit Python files. It is designing the boundaries around the model so that every capability is scoped, auditable, and reversible.

By pairing **Google-managed MCP servers** (read-only eyes), **ADK on Agent Runtime** (structured reasoning outside the cluster), the **Antigravity SDK on Cloud Run jobs** (policy-gated, OS-sandboxed edits without push rights), and **Cloud Deploy** (human-approved GitOps with canary-vs-stable verification), you get an operations workflow where you never have to blindly trust the model with production. You only have to trust the guardrails around it.

If you want to explore a complete working reference implementation of this pattern, you can check out the companion repository below.