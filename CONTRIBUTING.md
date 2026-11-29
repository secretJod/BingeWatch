# Contributing

## Branches
`main` is always releasable: CI passes and the app runs. Nobody commits to it directly.

Every change gets its own short-lived branch, cut from the latest `main`:

| Prefix | Use for | Example |
|---|---|---|
| `feature/` | new functionality | `feature/device-stream-tab` |
| `fix/` | bug fixes | `fix/ios-fullscreen-chat` |
| `ui/` | visual and copy changes | `ui/tablet-layout` |
| `perf/` | speed and resource use | `perf/segment-prefetch` |
| `docs/` | README, protocol, guides | `docs/branch-workflow` |
| `chore/` | tooling, CI, dependencies | `chore/bump-hls-js` |

```sh
git switch main && git pull
git switch -c feature/my-change
# ...commit in small, focused steps...
git push -u origin feature/my-change
```

Then open a pull request into `main`.

## Pull requests
- One topic per PR, with a description of what changed, why, and how it was tested.
- CI (`npm test` and `npm run e2e`) must pass before merging.
- Use **Squash and merge** so `main` gets one clean commit per change, then delete the branch.
- Protocol changes update `docs/PROTOCOL.md` in the same PR.

## Commits
Imperative subject of 72 characters or fewer ("Add device stream tab", not "added stuff"), a blank line, then a body explaining *why* when it isn't obvious.

## Before pushing
```sh
npm test          # server integration tests
npm run e2e       # 3 simulated viewers + leak check (needs ffmpeg)
```
