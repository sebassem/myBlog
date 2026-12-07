---
title: "Skills over MCP, Background Tasks, and Human Sign-Off on Google Cloud"
description: "A hands-on walkthrough of building a private Cloud Run MCP server backed by Google Cloud Agent Registry for versioned Skills over MCP, async MCP Tasks, and stateless Elicitation with Gemini 3.8 Flash."
images:
  - "https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/banner.png"
date: 2026-12-06 10:00:00 +0200
tags: ["GCP", "AI", "MCP", "Cloud Run", "Agent Registry"]
categories: ["posts"]
draft: false
---

Anthropic recently released a very cool update to the Model Context Protocol ([Skills over MCP, Tasks, and more](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more)). It solves three real challenges you hit when running  production, enterprise-wide MCP servers.

<!--more-->

Up until now, most MCP servers worked in a simple loop: the agent calls a tool, waits for it to finish, reads the output or executes an action. If you needed to call that MCP server in a certain way, like passing certain parameters or chain some tools, you would either rely on the LLM or use agent skills. Also if the tool is long-running, the agent will probably get stuck waiting for it to finish. And lastly, if the action to be taken is critical, you had to implement a human-in-the-loop workflow to handle this.

The new MCP update introduces three capabilities that solve those challenges:

- Skills over MCP
- Tasks
- Elicitation

In this post, I will walk you through those new features through a demo for a car insurance company to show you how they work.
---

## What are Skills over MCP, Tasks, and Elicitation?

Instead of treating an MCP server as a passive list of functions, these three additions let the server guide the agent, run slow jobs asynchronously, and ask a human before making a risky change.

Here is what each piece does:

- **Skills over MCP**: Your MCP server can bundle reusable playbooks (`SKILL.md` files and rule docs) right next to its tools. The client only sees a short summary of available skills at first, and only downloads the full instructions when a task actually needs them. This allows to centralize the skills needed to interact with the MCP server instead of having skills scattered everywhere.
- **Tasks**: Slow tools can return a `task_id` immediately and keep running in the background. You can keep chatting, call other tools, or even launch several background jobs at the same time while checking `tasks/get` for status.
- **Elicitation (Human Sign-Off)**: When a tool hits a high-risk step, it can pause and ask a human for a structured decision (like approve, change the amount, or flag for review) before saving anything.

---

## Demo architecture on Google Cloud

Let's go through a realistic business scenario to test all three capabilities end-to-end. I built a simple **car claim review process** where a human reviewer uses an AI assistant to check incoming car repair claims.

To keep this realistic for an enterprise environment, I stored our two playbooks (`car-claim-review` and `home-claim-review`) in **Google Cloud Agent Registry** as skills, which gives you immutable skill revisions, IAM access control, and automatic security scanning out of the box.

<!-- PLACEHOLDER: diagram (1).png -> upload as diagram.png -->
![Architecture diagram showing the MCP Client connecting to a private Cloud Run FastMCP server backed by Agent Registry, Firestore, Cloud Storage, and Gemini 3.8 Flash](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/diagram.png)

For the demo data, I created one active policy (`POL-8821`, `$50,000` max payout, `$500` deductible, meaning the customer pays the first `$500`) and two open claims with repair estimates in Cloud Storage:

- **Clean claim (`CLM-2026-0420`)**: `$2,900` repair cost (`$2,400` payout after the `$500` customer share) from a repair shop (`SHOP-CA-02`, `0%` past fraud rate). Under our `$5,000` limit, so it can be approved automatically.
- **Flagged high-value claim (`CLM-2026-0419`)**: `$9,250` repair cost (`$8,750` payout) from a repair shop (`SHOP-CA-09`) with 3 prior fraud flags (`30%` fraud rate) and a bill `1.71x` higher than the local average. This claim must pause for a human reviewer to approve or adjust the payout.

---

## Provisioning with Terraform & Publishing Skills to Agent Registry

What we will need to deploy for this demo:

- **Google Cloud Agent Registry:** to store and version our skills
- **A Cloud Storage bucket:** to store the repair estimates
- **Firestore:** for policies, live claims, repair-shop history, and saved decisions
- **A dedicated Service Account:** with least-privilege IAM roles (`datastore.user`, `storage.objectViewer`, `aiplatform.user`, `agentregistry.viewer`)
- **A private Cloud Run service:** so nothing is exposed to the public internet

Apply Terraform and run `seed_gcp.py` to seed Firestore, upload the repair estimates to Cloud Storage, and publish both skills (`car-claim-review` and `home-claim-review`) to Agent Registry:

<!-- PLACEHOLDER: Screenshot 2026-12-06 at 9.22.47 PM.png -> upload as 01.png -->
![Screenshot showing Home Claim Review and Car Claim Review published as active private skills in Google Cloud Agent Registry](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/01.png)

<!-- PLACEHOLDER: Screenshot 2026-12-06 at 9.23.38 PM.png -> upload as 02.png -->
![Screenshot showing seeded repair estimate files for CLM-2026-0419 and CLM-2026-0420 in Cloud Storage](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/02.png)

<!-- PLACEHOLDER: Screenshot 2026-12-06 at 9.24.41 PM.png -> upload as 03.png -->
![Screenshot showing open claims CLM-2026-0419 and CLM-2026-0420 linked to POL-8821 in Firestore](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/03.png)

> **NOTE:** When you create a private skill in Agent Registry, it automatically prefixes the resource ID with `private-` (e.g., `private-car-claim-review`) and runs an async security scan (~60–90 seconds in my test run) before the revision becomes active and downloadable.

<!-- PLACEHOLDER: Screenshot 2026-12-06 at 9.28.53 PM.png -> upload as 04.png -->
![Screenshot showing Agent Registry skill details for Home Claim Review with private- URN prefix, Enforce and block security scanning mode, and no issues found](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/04.png)

---

## Building the Cloud Run MCP Server with FastMCP

I used **FastMCP (4.2+)** in Python because it supports Skills over MCP, background Tasks, and stateless Elicitation out of the box.

On startup, `_load_skills_dir()` pulls only the explicit skills listed in `AGENT_REGISTRY_SKILLS`, streams each active revision ZIP, unzips it into `/tmp/agent_registry_skills`, and hands that folder to FastMCP:

```python
mcp = FastMCP("insurance-claims-workbench")
mcp.add_provider(SkillsDirectoryProvider(_load_skills_dir(), reload=True))  # Downloads skills from Agent Registry
mcp.add_extension(TasksExtension())                                         # Background Tasks
```

The server exposes three focused tools:

1. **`get_policy_details(policy_id)`**: A fast synchronous Firestore read returning the policy status, max payout, and deductible.
2. **`investigate_claim(claim_id)`**: Decorated with `@mcp.tool(task=True)` so it runs as a background Task. It reads the claim files in Cloud Storage with **Gemini-3.8-Flash**, checks the repair shop's history in Firestore, and saves the findings:

```python
@mcp.tool(task=True)
async def investigate_claim(claim_id: str, ctx: Context) -> dict[str, Any]:
    await ctx.report_progress(10, 100, f"Loading {claim_id} from Firestore...")
    claim_ref = _firestore().collection("claims").document(claim_id)
    claim = claim_ref.get().to_dict()

    await ctx.report_progress(40, 100, "Reading claim files in GCS...")
    extracted = await asyncio.to_thread(_extract_packet_with_gemini, claim_id)

    await ctx.report_progress(75, 100, "Checking repair-shop history in Firestore...")
    fraud = _check_shop_history(extracted)

    claim_ref.update({"status": "INVESTIGATED", "extracted_evidence": extracted, "fraud_signals": fraud})
    await ctx.report_progress(100, 100, "Investigation complete.")
    return {"claim_id": claim_id, "extracted_evidence": extracted, "fraud_signals": fraud}
```

3. **`save_claim_decision(...)`**: Saves the decision to Firestore. If the payout is over `$5,000` or `fraud_risk != "LOW"`, it returns an `InputRequiredResult` asking a human reviewer to confirm or override the payout:

```python
if payout_amount > AUTO_APPROVE_LIMIT or fraud_risk != "LOW":
    responses = ctx.input_responses or {}
    if "human_approval" not in responses:
        return _request_human_approval(claim_id, recommendation, payout_amount, fraud_risk, reason)

    approval = responses["human_approval"]
    if approval.action != "accept" or not approval.content:
        return {"claim_id": claim_id, "status": "WAITING_FOR_REVIEWER", "action": approval.action}

    final_decision = approval.content["decision"]
    final_payout = float(approval.content["approved_payout"])
    reviewer_note = str(approval.content["reviewer_note"])
    human_approved = True
```

---

## Testing the agent

First, here is the clean claim (`CLM-2026-0420`) running end-to-end: the agent loads the `car-claim-review` skill, starts the background investigation task while reading the policy and rule references, and auto-approves the `$2,400` payout under the `$5,000` threshold:

<!-- PLACEHOLDER: Screenshot 2026-12-06 at 9.38.03 PM.png -> upload as 05.png -->
![Screenshot showing the CLI agent loading the car-claim-review skill, launching a background investigation task, reading fraud and payout rules, and auto-approving CLM-2026-0420](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/05.png)

<!-- PLACEHOLDER: Screenshot 2026-12-06 at 9.39.34 PM.png -> upload as 06.png -->
![Screenshot showing the Gemini 3.8 Flash auto-approved claim review summary for CLM-2026-0420](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/06.png)

Next, let's look at the actual live trace when I asked the agent to review `CLM-2026-0419` which should trigger a human review:

```text
REPAIR ESTIMATE
Claim: CLM-2026-0419 | Vehicle ID: CAR-9941
Repair Shop: SHOP-CA-09 (Apex Auto Body, Los Angeles)
Damage Type: rear_bumper_and_trunk
Items: Rear bumper $2,400, Trunk lid $3,150, Sensors $1,900, Labor $1,800
TOTAL REPAIR COST: $9,250.00
```

```text
You> Review car claim CLM-2026-0419 under policy POL-8821
  [MCP -> list_skills] {}
  [MCP -> load_skill] {'skill_uri': 'skill://car-claim-review/SKILL.md'}
  [MCP -> start_claim_investigation] {'claim_id': 'CLM-2026-0419'}
  [MCP -> get_policy_details] {'policy_id': 'POL-8821'}
  [MCP -> read_skill_reference] {'resource_uri': 'skill://car-claim-review/references/fraud-rules.md'}
  [MCP -> read_skill_reference] {'resource_uri': 'skill://car-claim-review/references/payout-rules.md'}
  [MCP -> get_investigation_result] {'task_id': '-TFM7Iek7XgeypX4_zIzADoO1Lo_IrOodNd7TgJY3DY'}
  [MCP -> save_claim_decision] {'fraud_risk': 'MEDIUM', 'recommendation': 'APPROVED', 'claim_id': 'CLM-2026-0419', 'payout_amount': 8750, ...}

=== HUMAN SIGN-OFF REQUIRED (MCP Elicitation) ===
Human sign-off required for CLM-2026-0419: recommended=APPROVED, payout=$8,750.00, fraud_risk=MEDIUM.
Reason: Repair cost ($9,250) is 1.71x local average and shop SHOP-CA-09 has 3 prior fraud flags (30% rate).

Decision [APPROVED / DENIED / NEEDS_REVIEW] (default APPROVED): APPROVED
Approved payout amount ($): 7500
Reviewer note: Waiting on final repair receipt
```

<!-- PLACEHOLDER: Screenshot 2026-12-06 at 9.42.08 PM.png -> upload as 07.png -->
![Screenshot showing CLM-2026-0419 pausing at save_claim_decision and triggering the Human Sign-Off Required MCP Elicitation prompt](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/07.png)

<!-- PLACEHOLDER: Screenshot 2026-12-06 at 9.43.16 PM.png -> upload as 08.png -->
![Screenshot showing submitting the human sign-off override via MCP Elicitation and the completed claim review summary for CLM-2026-0419](https://images.seifbassem.com/images/Posts/mcp-skills-tasks-gcp/08.png)

Look closely at what the agent did on its own:

1. It called `list_skills` (pulled from Agent Registry) and loaded **only** `car-claim-review/SKILL.md`, skipping `home-claim-review`.
2. It launched `investigate_claim` as a background MCP Task, and **while that task was running**, it fetched `POL-8821` from Firestore and read both `fraud-rules.md` and `payout-rules.md`.
3. When it called `save_claim_decision`, the server paused via **Elicitation**, let me lower the payout from `$8,750` to `$7,500`, and saved my overridden decision to Firestore.

We also included `test_client.py` to test running **both** claims in parallel (`CLM-2026-0420` auto-approved with `human_approved=False`, and `CLM-2026-0419` paused for human override with `human_approved=True`).

---

## Trade-offs & Things I Ran Into

That works great end-to-end, so what real-world gotchas should you watch out for?

- **Don't call `ListSkills` blindly on Cloud Run startup**: Agent Registry's `ListSkills` returns 200+ Google-managed catalog skills alongside your private skills. On my first deploy, looping over all of them timed out Cloud Run's startup probe. Passing explicit `AGENT_REGISTRY_SKILLS=private-car-claim-review;private-home-claim-review` fixed it and keeps startup under 2 seconds.
- **Match folder names to `SKILL.md` frontmatter**: Agent Registry prefixes private skills with `private-`, while FastMCP's Agent Skills validator requires the extracted folder name to match the `name:` inside `SKILL.md`. Extracting each ZIP into `skill["frontmatter"]["name"]` resolves that cleanly.
- **Cloud Run CPU throttling & scaling**: Always pass `--no-cpu-throttling` so background MCP Tasks don't freeze after returning `task_id`. Keeping `--max-instances 1` lets FastMCP store task state in memory for `$0` extra cost; for multi-instance production scaling, add a **Memorystore for Redis** instance, pass `TasksExtension(url="redis://...")`, and remove `--max-instances 1`.

---

## Conclusion & Resources

Pairing **Google Cloud Agent Registry** with **Skills over MCP**, **background MCP Tasks**, and **stateless Elicitation** on private **Cloud Run** gives you a clean, enterprise-ready pattern: business teams version playbooks centrally, slow cloud jobs run without blocking users, and risky actions always pause for a human reviewer 😉

- [Demo Repository (`sebassem/blog-skills-over-mcp`)](https://github.com/sebassem/blog-skills-over-mcp)
- [Anthropic: Skills over MCP, Tasks, and more](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more)
- [FastMCP Documentation](https://gofastmcp.com)