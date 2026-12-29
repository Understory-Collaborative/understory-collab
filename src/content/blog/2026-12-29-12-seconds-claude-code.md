---
title: "The 12 Seconds From a Claude Code Talk on Why Failed Tests Pass"
slug: "12-seconds-claude-code"
date: "2026-12-29"
author: "Al Hulaton"
excerpt: "If your Claude Code hooks run your tests, a failing test can slip by and Claude will still report the work as finished. Here's how to fix it."
category: "BUILD"
tags: "Claude Code, hooks, AI engineering, software testing"
draft: true
source: "drive"
driveId: "1CbPfNIMbEZ4w1uPBKtwedofkrjlTSRcsn5pXsUojaag"
updated: "2026-12-29"
---

## The 12 Seconds From a Claude Code Talk on Why Failed Tests Pass

![](/blog-assets/12-seconds-claude-code/image-1.png)




I recently watched a Claude Code best-practices talk by Lydia Hallie, who works on the Claude Code team at Anthropic. The whole talk is good, and at around [13:09](https://www.youtube.com/watch?v=vlfCjWuv4es&t=789s) she spends about twelve seconds on a point I haven't seen many YouTubers or bloggers cover. If your Claude Code hooks run your test suite, a failing test can slip by and Claude will report the work as finished.

This matters whether or not you've connected Claude Code to your tests yet. The behavior has been in place since hooks launched in 2025, and it's easy to miss.

## Claude Code hooks don't follow Unix exit codes

When a program finishes, it returns an exit code. The Unix convention is 0 for success and anything else for failure, and many test runners, including Jest, Vitest, pytest, and Go's test tool, return 1 when tests fail.

Claude Code hooks read those codes differently. A hook is a script Claude Code runs at specific points, for example when Claude is about to end its turn. If the hook exits 0, Claude Code continues. If it exits 2, Claude Code stops and passes the error to Claude so it can respond. Any other code, including 1, is treated as a problem with the hook itself, and Claude Code carries on as if nothing happened.

That means a hook that runs your tests and returns their exit code won't stop anything when tests fail. Claude never sees the failure, finishes its turn, and falsely reports the task complete.

Anthropic made this choice on purpose. Scripts usually exit 1 when they crash, and treating 1 as a broken hook keeps one bad script from locking up a session. That makes sense from their side, but it catches anyone who expects Unix conventions to apply.

## Silent is the worst kind of wrong

The only sign of the problem is a hook error that appears in verbose mode, which most people don't have turned on. Everything else looks normal, so you go on believing the check works.

The costs add up over time. Broken code gets merged into branches and pull requests labeled as done. Reviewers rely on a check that never blocked anything. Teams that adopted AI to move faster spend that time chasing bugs in work they thought was finished days ago.

## How to fix it

Keep conventional exit codes in your tests, and translate test failures to exit code 2 in your Claude Code hooks. Your test framework and CI pipeline don't change.

You can wrap the test command inside the hook, put that logic in one shared script every hook calls, or have the hook return a JSON block decision, which adds options like a separate message for you. Telling Claude in CLAUDE.md to run the tests also works, but Claude can forget an instruction.

Run the check from a Stop hook so Claude has to fix failures before it finishes. Send the test output to Claude, check the stop\_hook\_active field so an unfixable test doesn't loop, and set a timeout.

If you're starting from scratch, use a Stop hook with a shared wrapper script that exits 2. Then break a test on purpose and confirm Claude fixes it.

## The bigger pattern

This is one example of a common problem. Teams bring AI tools into their delivery process quickly and assume the safeguards work because nothing has failed loudly yet. They've attached a firehose to an old drip irrigation system. At Understory Collaborative, the gaps between tools, teams, and processes are the work we do.

If this sounds like your team, you can start at [understorycollab.com](/) in one of three ways. Take What's On Fire?, a six-question self-check that gives you a written read on where your engineering team stands. Try the Technical Product Manager self-check to rate your strengths. Or join our free office hours on Tuesdays from 8:30 to 9:00 a.m. Pacific, a small group on Zoom where you can bring questions about AI adoption and sustainable team velocity.

* * *

**To preview:** keep your copy in the **Drafts** folder, then run the sync (GitHub Actions → Blog sync from Google Drive → Run workflow). Your private preview link is ready about a minute later.

**To publish:** move your copy into the **Published** folder. It goes live within a day, or right away if you run the sync.
