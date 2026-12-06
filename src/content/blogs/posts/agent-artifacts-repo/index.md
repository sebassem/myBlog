---
title: "Agent Artifacts: My day-to-day AI Skills, Agents & Plugins"
description: "An open-source collection of reusable AI skills, custom agent definitions, and plugins built for Claude Code, Codex, Gemini CLI, and Antigravity."
images:
  - "https://images.seifbassem.com/images/Posts/agent-artifacts-repo/banner.jpg"
date: 2026-12-06 13:00:00 +0200
tags: ["AI", "Agentic AI", "Skills", "Claude Code", "Codex", "Gemini CLI"]
categories: ["posts"]
draft: false
---

<!--more-->

## Overview

During my daily work and personal projects, I find myself wasting a good amount of time doing certain tasks over and over again. Honestly, before AI, it didn't seem like a lot of wasted time, but now with everything moving very fast and the dynamics of work changing, I find myself needing to automate lots of those activities.

I open-sourced a repository ([`sebassem/agent-artifacts`](https://github.com/sebassem/agent-artifacts)) where I publish a collection of AI building blocks that I actively build and use across various agentic tools and harnesses. The repository organizes reusable **Skills** (`SKILL.md` + supporting files), custom **Agent definitions**, and bundled **Plugins** so anyone can adopt practical AI workflows in seconds.

Every artifact can be installed directly via the Skills CLI (`npx skills add sebassem/agent-artifacts`) or copied into a project's skills directory.

### Featured Skills

* **`think-with-me`** - A coaching skill that helps AI guide you through architectural decisions, designs, and diagnoses instead of simply answering for you. Maintains a living thinking board and enforces one focused question per turn. If you are worried about AI affecting your cognitive capabilities, this skill will help you.
* **`task-preread`** - Researches and produces a concise, cited pre-read brief to get you into flow before starting a task, meeting, design review, or reply.

### Key Highlights

* **Cross-Tool Portability** - Works seamlessly across Claude Code, Codex, Gemini CLI, and Antigravity
* **One-Command Installation** - Install individual skills with `npx skills add sebassem/agent-artifacts --skill <name>`
* **Safe Invocation Controls** - Uses explicit-only triggers (`disable-model-invocation: true`) where appropriate so specialized coaching skills never hijack normal conversations
* **Modular Repository Layout** - Clean separation across `skills/`, `agents/`, and `plugins/` as the library grows

## Repository

Check out the repo and install any skill directly: [github.com/sebassem/agent-artifacts](https://github.com/sebassem/agent-artifacts)
