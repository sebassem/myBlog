---
title: "Migrating my AI portfolio website from Azure to Google Cloud Run"
description: "How I migrated my Astro and FastAPI AI portfolio from Azure Container Apps and Microsoft Foundry to Google Cloud Run, Gemini Platform, and Firestore Vector Search for under $2/month."
images:
  - "/images/posts/ai-portfolio-gcp/architecture.png"
date: 2026-12-01 16:00:00 +0200
tags: ["Google Cloud", "AI", "Cloud Run", "Terraform", "Gemini Platform"]
categories: ["posts"]
draft: true
---

<!--more-->

Earlier this year, I shared [how I built my AI-powered portfolio website on Azure](/blogs/posts/ai-portfolio-website/) using Azure Container Apps, Microsoft Foundry, Azure AI Search, and Bicep for under $10/month.

That setup ran reliably, so why move it?

Two reasons: I wanted to cut the monthly hosting bill even further (especially the fixed ~$5/month Azure Container Registry Basic cost), and I wanted a real, production hands-on migration to **Google Cloud** covering serverless containers, Gemini Platform, Firestore vector search, Terraform, and keyless Workload Identity Federation (WIF).

Instead of doing a risky rip-and-replace, I deployed the Google Cloud stack **in parallel** alongside Azure, tested everything end-to-end on Cloud Run, cut over Cloudflare DNS with zero downtime, and then cleaned up the old Azure resources.

In this post, I will walk through:

- 🏗️ **Azure to Google Cloud mapping** (architecture and key design trade-offs)
- 🧠 **AI pipeline & RAG** (Gemini Platform `gemini-3.8-flash` + Firestore Native Vector Search)
- 🔐 **Zero-trust security** (private IAM-only Cloud Run backend with OIDC ID tokens and keyless WIF)
- 🏭 **Terraform & CI/CD** (why I separated GitHub WIF into a bootstrap script + GCS remote state)
- 💲 **Real cost comparison** (Azure ~$8-10/month vs Google Cloud ~$0.50-1.50/month)
- 🚧 **Cutover gotchas** (Cloudflare Error 525, `www` redirect rules, and WIF soft-delete traps)

## Architecture

The high-level flow stays clean and serverless, with Cloudflare at the edge and two scale-to-zero Cloud Run services in `europe-west1`:

![seifbassem.com High-Level Google Cloud Architecture](/images/posts/ai-portfolio-gcp/architecture.png)

### Azure to Google Cloud Service Mapping

| Layer | Previous (Azure) | New (Google Cloud) | Why I Made the Switch |
|-------|------------------|--------------------|-----------------------|
| **Edge / CDN / WAF** | Cloudflare (Free) | Cloudflare (Free) | Unchanged, works identically in front of Cloud Run |
| **Frontend Hosting** | Azure Container Apps (Astro SSR) | Cloud Run v2 (`portfolio-web`) | True scale-to-zero with generous always-free tier |
| **Backend API** | Azure Container Apps (`ingressExternal: false`) | Cloud Run v2 (`portfolio-api`, IAM-only) | Private service-to-service auth using Google OIDC ID tokens |
| **LLM Inference** | Microsoft Foundry (`DeepSeek-V3.2`) | Gemini Platform (`gemini-3.8-flash` + `gemini-3.5-flash-lite`) | Native `google-genai` SDK via ADC, parameterized in Terraform |
| **Embeddings** | Microsoft Foundry (`text-embedding-ada-002`) | Gemini Platform (`text-embedding-005`) | 768-dim embeddings matching Firestore vector index |
| **RAG Vector Store** | Azure AI Search (Free) + Blob Storage | Cloud Firestore Native Vector Search | Shares the exact same free-tier DB as rate limiting, zero extra services |
| **Rate-Limit Storage** | Azure Table Storage | Cloud Firestore (`ratelimits` collection) | Persistent per-IP SlowAPI counters across cold starts |
| **Container Registry** | Azure Container Registry (Basic, ~$5/mo) | Artifact Registry (`europe-west1`) | 0.5 GB always-free tier with cleanup policy keeping 5 recent versions |
| **Infrastructure as Code** | Bicep + AVM | Terraform + GCS Remote State | Clean, portable IaC with isolated bootstrap for GitHub WIF |

### Key Trade-offs

- **Firestore Native Vector Search vs Gemini Platform Search**: I could have used Gemini Platform Search (Discovery Engine) as a 1:1 equivalent to Azure AI Search, or loaded all markdown files directly into Gemini's 1M context window. Firestore Native Vector Search (`find_nearest()`) hit the sweet spot: it runs inside the same always-free Firestore database I already needed for rate limiting, indexes both my 25 Markdown files and my resume PDF (`68` chunks total), and adds zero extra services to manage.
- **Artifact Registry vs Docker Hub**: On Azure, I initially avoided ACR's ~$5/month cost by pushing to Docker Hub. On Google Cloud, Artifact Registry includes a 0.5 GB always-free tier and native IAM pull from Cloud Run, so with a cleanup policy keeping only the 5 newest versions, it stays free and private with no external registry credentials.
- **Parallel Rollout Before Cutover**: Rather than modifying the live Azure deployment in place, I kept all Bicep templates, `litellm_app.py`, and Azure workflows untouched while building the GCP stack alongside them. Even the Astro OIDC auth helper checks for Cloud Run's `K_SERVICE` environment variable and acts as a clean no-op on Azure.

## AI Pipeline on Gemini Platform & Firestore

I kept the same cost-efficient **two-stage AI pipeline** from the Azure version, but swapped LiteLLM + Azure SDKs for Google's native `google-genai` SDK and `google-cloud-firestore`.

```
User Question -> Stage 1 Classifier (gemini-3.5-flash-lite) -> Firestore Vector Search (COSINE) -> Stage 2 Streaming (gemini-3.8-flash)
```

### Model Selection (And Why I Skipped DeepSeek on GCP)

Before picking a model, I checked whether running DeepSeek via Gemini Platform Model Garden (MaaS) would save money. At portfolio traffic volumes (rate-limited to `3/day` per IP), the difference between DeepSeek V4.1 Flash and Gemini was literally **pennies per month** ($0.10 to $0.30/month), while third-party MaaS models require manual opt-in, a separate OpenAI-compatible client, and carry more deprecation churn.

Instead, I went native with Gemini Platform and parameterized the model names in Terraform so I can switch anytime (for example, to `gemini-4-hydrogen` or `gemini-3.5-flash-lite`) without touching application code:

| Stage | Model | Purpose |
|-------|-------|---------|
| **Stage 1: Classification** | `gemini-3.5-flash-lite` | Ultra-fast, low-cost TRUE/FALSE filter for off-topic questions |
| **Stage 2: RAG Streaming** | `gemini-3.8-flash` (`thinking_level="LOW"`) | High-quality grounded answers streamed via SSE |
| **Embeddings** | `text-embedding-005` | 768-dimensional vectors for Firestore `COSINE` similarity search |

One important API detail with `gemini-3.8-flash` (and `gemini-4-hydrogen`): Gemini 3.x/4 models drop legacy sampling parameters like `temperature`, `top_p`, and `top_k`, and control reasoning effort through `thinking_level` (`LOW`, `MEDIUM`, `HIGH`). Setting `thinking_level="LOW"` keeps time-to-first-token fast for streaming Q&A:

```python
config = types.GenerateContentConfig(
    system_instruction=system_prompt,
    max_output_tokens=1024,
    thinking_config=types.ThinkingConfig(thinking_level=GEMINI_THINKING_LEVEL),
)

stream = await client.aio.models.generate_content_stream(
    model=GEMINI_MODEL,
    contents=question,
    config=config,
)
```

### RAG with Firestore Native Vector Search

Whenever portfolio Markdown files or my resume PDF change in `astro/src/content/portfolio/`, GitHub Actions runs an ingestion script (`app/scripts/ingest_portfolio.py`) that chunks the documents, generates 768-dim embeddings with `text-embedding-005`, upserts them into Firestore's `portfolio_chunks` collection, and cleans up any stale chunks.

At query time, retrieval is just a few lines using `find_nearest()`:

```python
vector_query = collection.find_nearest(
    vector_field="embedding",
    query_vector=Vector(query_embedding),
    distance_measure=DistanceMeasure.COSINE,
    limit=top_k,
)
```

### Persistent Rate Limiting in Firestore

To keep the `3/day` per-IP SlowAPI rate limit persistent across Cloud Run cold starts, I wrote a drop-in `FirestoreStorage` backend mirroring my old `AzureTableStorage` class. It uses transactional increments in a `ratelimits` collection and reads `CF-Connecting-IP` first so rate limits track real visitor IPs behind Cloudflare.

## Security

Just like the Azure version, keeping costs low did not mean cutting corners on security.

### Private Backend with Cloud Run OIDC Auth

On Azure Container Apps, `portfolio-api` was hidden using internal-only VNet ingress (`ingressExternal: false`). On Cloud Run, I achieved the same zero-trust boundary without paying for a VPC connector or Load Balancer:

1. `portfolio-api` is deployed with `--no-allow-unauthenticated` (no `allUsers` invoker). Direct requests to its `*.run.app` URL immediately return `403 Forbidden`.
2. Only `portfolio-web-sa` is granted `roles/run.invoker` on `portfolio-api`.
3. On every `/api/ask` and `/api/warmup` call, `portfolio-web` fetches and caches (for 50 minutes) a short-lived Google OIDC ID token from the Cloud Run metadata server:

```typescript
const metadataUrl =
  `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity` +
  `?audience=${encodeURIComponent(audience)}`;

const response = await fetch(metadataUrl, {
  headers: { 'Metadata-Flavor': 'Google' },
});
```

### Least-Privilege Service Accounts & Strict Supply Chain Pinning

| Security Feature | Implementation |
|-----------------|----------------|
| **No Static Keys** | Application Default Credentials (ADC) at runtime + Keyless WIF OIDC in GitHub Actions |
| **Dedicated Service Accounts** | `portfolio-web-sa` (`run.invoker` only), `portfolio-api-sa` (`aiplatform.user` + `datastore.user` only) |
| **Private Terraform State** | GCS bucket with uniform bucket-level access, versioning, and public access prevention enforced |
| **Hardened Containers** | Multi-stage builds, non-root users, and CI-enforced strict `==` version pinning in `app/requirements.txt` |

## Terraform & CI/CD

### Why I Separated Bootstrap from App Terraform

My first instinct was to put Workload Identity Federation (WIF) and `github-deployer-sa` inside the same Terraform root as Cloud Run and Firestore. I quickly realized that creates two traps:

1. Running `terraform destroy` on your app environment would destroy the very WIF identity GitHub Actions uses to deploy.
2. **GCP soft-deletes Workload Identity Pools for 30 days.** Destroying and re-applying with the same pool name throws `409 ALREADY_EXISTS` for a month.

The clean fix was a two-layer split:
- **One-time bootstrap script (`infra/terraform/bootstrap-github.sh`)**: Idempotent `gcloud` script run once locally to create the WIF pool/provider, `github-deployer-sa`, and the private GCS remote state bucket.
- **App Terraform (`infra/terraform/main.tf`)**: Manages Cloud Run, Artifact Registry, Firestore + 768-dim vector index, and runtime service accounts, storing state in GCS. Now I can destroy and recreate the app stack freely without ever breaking CI/CD auth.

### Consolidating from 8 Workflows Down to 2

After DNS cutover, I deleted all legacy Azure files (Bicep, `litellm_app.py`, 13 Azure/Docker Hub GitHub secrets) and consolidated the CI/CD pipeline into just **2 GitHub Actions workflows**:

1. **`deploy.yml`**: Uses `dorny/paths-filter` to detect what changed on push to `main` and runs only what is needed (build/deploy `portfolio-api`, build/deploy `portfolio-web`, and/or re-embed Firestore vectors).
2. **`terraform.yml`**: Manual `workflow_dispatch` for `plan`, `apply`, or `destroy` with a `gemini_model` input parameter.

## Cost Comparison: Azure vs Google Cloud

Here is how the monthly cost compares for typical portfolio traffic:

| Component | Azure Monthly Cost | Google Cloud Monthly Cost |
|-----------|--------------------|---------------------------|
| **Frontend + Backend Containers** | ~$2-5 (Container Apps) | ~$0.00 (Cloud Run always-free tier) |
| **Container Registry** | ~$5.00 (ACR Basic) | ~$0.00 (Artifact Registry 0.5 GB free tier) |
| **RAG Search & Rate-Limit DB** | ~$0.01 (AI Search Free + Table Storage) | ~$0.00 (Firestore always-free tier) |
| **LLM + Embeddings** | ~$0.10 (Microsoft Foundry) | ~$0.30-1.00 (Gemini Platform `gemini-3.8-flash`) |
| **Secrets / Remote State / CDN** | ~$0.02 (Key Vault + Cloudflare Free) | ~$0.01 (GCS tfstate + Cloudflare Free) |
| **Total** | **~$8-10/month** | **~$0.50-1.50/month** |

Eliminating ACR Basic alone cut ~$5/month off the baseline, and Cloud Run's free tier covers virtually all compute for a low-traffic portfolio.

## Real-World Cutover Gotchas

A few practical lessons from the live migration that are easy to hit on your first Cloud Run cutover:

- **Cloudflare Error 525 during Cloud Run domain mapping**: When you point `A` and `AAAA` records to Cloud Run, leave Cloudflare on **DNS only (grey cloud)** for 10-15 minutes until Google finishes issuing its managed TLS certificate (`CertificateProvisioned: True`). Turning on the orange cloud too early blocks Google's ACME verification and throws Error 525. Once the cert is active, switch back to **Proxied (orange cloud)** with SSL/TLS on **Full (strict)**.
- **`www` needs more than a CNAME**: A `CNAME www -> seifbassem.com` alone isn't enough because Cloud Run rejects unknown host headers. Using Cloudflare's built-in **"Redirect from WWW to Root"** 301 Redirect Rule handles it cleanly at the edge and avoids duplicate `www` indexing in Search Console.
- **Different Google accounts for Search Console vs GCP**: If your domain is verified in Search Console under a different Google account than your GCP project, just add your GCP email as an **Owner** in Search Console (or add a second verification TXT record in Cloudflare). Cloud Run recognizes ownership immediately without affecting your existing Search Console setup.
- **IAM API rate limits on brand-new GCP projects**: Firing 8 sequential `gcloud projects add-iam-policy-binding` calls in a tight loop on a freshly created project can trip `cloudresourcemanager.googleapis.com`'s per-minute read quota (`429 RESOURCE_EXHAUSTED`). Making the bootstrap script idempotent lets you simply wait 60 seconds and re-run cleanly.

## Conclusion

Moving `seifbassem.com` from Azure to Google Cloud Run let me cut the monthly hosting bill down to roughly **$1/month** while keeping the same zero-trust security posture, scale-to-zero architecture, and streaming RAG experience.

Having both architectures under my belt (Azure Container Apps + Bicep + Microsoft Foundry, and now Cloud Run + Terraform + Gemini Platform + Firestore) also made it clear how cleanly modern serverless AI patterns translate across clouds when you stick to open standards like containers, OIDC, and IaC.

You can check out the full Google Cloud + Terraform implementation on [GitHub](https://github.com/sebassem/my-portfolio-page).

---

**Want to test the new Gemini 3.8 Flash + Firestore RAG backend? Try the AI assistant on [seifbassem.com](https://seifbassem.com) (just remember there is still a 3/day rate limit 😉).**
