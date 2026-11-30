# cloud

The hosted Telos product lives here. This directory is a hard boundary:

- Nothing under `packages/`, `examples/`, or `apps/` may import from `cloud/`.
- Code here consumes the framework only through published package exports.
- It has its own workspace entries and can be split into a separate repository
  without touching the root configuration.
