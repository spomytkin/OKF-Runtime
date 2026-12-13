## What does this change?

<!-- One or two sentences. Link the issue it addresses, if any. -->

## Checklist

- [ ] Tests pass: `python -B -m unittest discover -s tests -p 'test_*.py'`
- [ ] New/changed behavior is covered by tests (or this is docs-only)
- [ ] Documentation updated (README / `references/USAGE.md` / `SKILL.md` as relevant)
- [ ] `CHANGELOG.md` updated under **Unreleased**
- [ ] If versions changed, they agree everywhere: `pyproject.toml`,
      `CHANGELOG.md`, `SKILL.md`, `.claude-plugin/plugin.json`
- [ ] Skill guidance stays domain-generic (no single-use-case specifics in
      `SKILL.md`); guidance changes cite the evidence or eval behind them
