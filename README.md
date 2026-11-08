# Dependency Risk Advisor

Should we adopt this npm package? Five cooperating agents gather evidence — dependency tree, known vulnerabilities, maintenance and license health, upgrade paths — and a rule engine with AI explanation produces an **Adopt / Adopt with conditions / Avoid** verdict.

A portfolio project by Miki Sharon demonstrating AI product management: deciding where AI belongs, guarding it, and measuring it.

| Agent | Type | Source |
|---|---|---|
| Parser | Code | deps.dev |
| Vulnerability | Code | OSV.dev |
| Health | Code | npm registry, deps.dev, GitHub |
| Fix | Code + AI | OSV fix data, changelogs |
| Summary | Rules + AI | All of the above |

## Docs
- [Product requirements](docs/PRD.md)
- [Data contracts](docs/contracts.md)
- Agent specs: [Parser](docs/agents/parser.md) · [Vulnerability](docs/agents/vulnerability.md) · [Health](docs/agents/health.md) · [Fix](docs/agents/fix.md) · [Summary](docs/agents/summary.md)
- [Evaluation](eval/README.md) · [Build plan](docs/build-plan.md)

## Status
Specs complete. Implementation in progress.
