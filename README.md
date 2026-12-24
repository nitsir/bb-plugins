# nitsir/bb-plugins

Private collection of personal [bb](https://github.com/get-bb/bb) plugins.
Not a public marketplace listing — install directly from git:

```sh
bb plugin install git:https://github.com/nitsir/bb-plugins.git@^0.1.0 --plugin thread-cost --tag-prefix thread-cost/
bb plugin install git:https://github.com/nitsir/bb-plugins.git@^0.1.0 --plugin nested-git --tag-prefix nested-git/
bb plugin install git:https://github.com/nitsir/bb-plugins.git@^0.1.0 --plugin thread-export --tag-prefix thread-export/
bb plugin update thread-cost   # later releases in the same range
```

| Plugin | What |
|---|---|
| `thread-cost` | Pi cost of the current thread above the composer + sidebar row badge |
| `nested-git` | Discovers nested git repositories in a workspace; per-repo status/diff/branch/commit |
| `thread-export` | Exports a rendered message, text selection, or the displayed conversation to a print-ready A4 PDF |
