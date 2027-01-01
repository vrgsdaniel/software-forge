# Matt Pocock skills for Codex

The checkout includes the promoted skills from [mattpocock/skills](https://github.com/mattpocock/skills).
Start a new Codex session in a trusted checkout. No plugin or installer is needed.
The repository's AGENTS.md still applies. Installation grants no permission to
publish, change settings, or handle secrets. Review templates before use,
especially wizard, whose example can write .env and GitHub Actions secrets.

## Reproduce or update

Use Git to check out the revision in mattpocock.lock.json from its source in
a separate directory. For updates, review the new commit and the skills list
in .claude-plugin/plugin.json first. Check scripts, permissions, external
actions and name collisions. Skip unrelated directories and installer scripts.

Copy each listed directory intact to .agents/skills/<basename> in a clean
staging area and copy LICENSE to .agents/mattpocock.LICENSE. Compare against
the previous lock before replacing or retiring vendored files. Preserve local
skills. Record the full commit, plugin version and each source path's Git tree
ID from `git rev-parse HEAD:<path>` in the lock. After staging, verify each
ID against `git rev-parse <commit>:.agents/skills/<basename>` in a fresh
clone of the resulting Forge commit.
