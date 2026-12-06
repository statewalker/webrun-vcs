---
title: StateWalker VCS
description: A git-compatible version control system in pure TypeScript.
kind: landing
tagline: Read and write git repositories in browsers and on servers, byte for byte with native git.
cta: { text: Run the examples, link: /examples/ }
---

## Why

- **Portable**: files go through a FilesApi; the rest is Web Streams, Web Crypto and `fetch`. The
  same code runs in Node and in this tab.
- **Native parity**: every command is twinned against native git, so status, diffs, logs and
  commit ids are git's own.

## Try it here

The [live examples](/examples/) run the packages in your browser: a repository in memory,
branches and a conflicting merge, git's object bytes, a real `.git` directory, clone and push
between two repositories, and a playground you drive yourself.
