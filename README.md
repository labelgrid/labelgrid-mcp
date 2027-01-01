# LabelGrid MCP — workspace

[![npm version](https://img.shields.io/npm/v/%40labelgrid%2Fmcp)](https://www.npmjs.com/package/@labelgrid/mcp) [![CI](https://github.com/labelgrid/labelgrid-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/labelgrid/labelgrid-mcp/actions/workflows/ci.yml) [![LabelGrid MCP server](https://glama.ai/mcp/servers/@labelgrid/labelgrid-mcp/badges/score.svg)](https://glama.ai/mcp/servers/@labelgrid/labelgrid-mcp)

> **Deprecation notice (`@labelgrid/mcp`):** The standalone `@labelgrid/mcp` Node.js server is deprecated and will sunset on **March 1, 2027**. Use the **Hosted LabelGrid MCP server** at `https://api.labelgrid.com/mcp` instead (OAuth 2.1, no local Node.js runtime or static API token required). See the [Hosted LabelGrid MCP guide](https://help.labelgrid.com/en/developers/mcp-server/) for setup and migration steps. `@labelgrid/cli` and `@labelgrid/core` remain available for scripted terminal workflows and binary audio or artwork uploads.

The official [LabelGrid](https://labelgrid.com) tooling for the LabelGrid public API, organised
as an npm workspace.

**Looking for the MCP server docs?** For new AI client connections, use the hosted server at
`https://api.labelgrid.com/mcp` ([setup guide](https://help.labelgrid.com/en/developers/mcp-server/)).
Legacy `@labelgrid/mcp` docs (deprecated, sunsetting March 1, 2027) live in
[`packages/mcp/README.md`](./packages/mcp/README.md).

## Packages

| Package | What it is |
| --- | --- |
| [`@labelgrid/mcp`](./packages/mcp) | **Deprecated (sunsets March 1, 2027).** Legacy local MCP server over the LabelGrid public API. Migrate to the hosted server at `https://api.labelgrid.com/mcp`. |
| [`@labelgrid/cli`](./packages/cli) | The `labelgrid` command-line tool — the same API surface for terminals and scripts: catalog, releases, files, analytics, royalties, webhooks, and distribution, with `--json` output for pipelines. |
| [`@labelgrid/core`](./packages/core) | The shared API client: HTTP transport with structured errors, presigned-URL uploads, content-type allowlists, the catalog-entity registry, and redacting logging. Used by every LabelGrid tool built on the public API. |

## Command-line tool

Full docs (auth setup, every command group, scripting, safety model) live in
[`packages/cli/README.md`](./packages/cli/README.md). Quickstart:

```bash
npm install -g @labelgrid/cli          # Node 20+; installs the `labelgrid` command
export LABELGRID_API_TOKEN=...         # or run `labelgrid auth login`
labelgrid auth whoami                  # verify the token
labelgrid catalog search --type release --json | jq '.data[].id'
```

## Agent skill

[`skills/labelgrid-release/SKILL.md`](./skills/labelgrid-release/SKILL.md) is an agent
skill for the full release lifecycle — draft a release and its tracks, upload audio and
artwork, validate, review, distribute, and track delivery — with the exact MCP tool and
CLI command for each step and guidance on which vehicle fits. Point an agent at the file,
or drop it into your assistant's skills directory, to teach it the end-to-end LabelGrid
release flow.

## Layout & build arrangement

- The root `package.json` is a **private workspaces manifest**; its scripts fan out to the
  packages (`npm run build` builds `@labelgrid/core` first, then `@labelgrid/mcp` and
  `@labelgrid/cli`; `npm test` runs each package's suite). Contributors work from the repo
  root: `packages/core` is the shared client, `packages/mcp` the MCP server, `packages/cli`
  the command-line tool — the two products are thin adapters over core.
- Each package has its **own `tsconfig.json`** extending the shared `tsconfig.base.json`
  (no TypeScript project references — the explicit root build chain keeps ordering correct and
  simple). `@labelgrid/mcp` imports `@labelgrid/core` through the workspace link and compiles
  against its built declarations.
- Unit tests run per package via each package's `vitest.config.ts`. The MCP package aliases
  `@labelgrid/core` to the sibling package's TypeScript source, so running tests never requires
  a prior core build.
- Repo-wide checks live in `scripts/` and run from the root: `npm run lint`,
  `npm run leak-guard`, `npm run check-coverage`, `npm run gen-docs`, `npm run measure-tokens`.

## Development

```bash
npm ci            # install the whole workspace
npm run build     # build core, then mcp and cli
npm test          # unit suites for every package
npm run lint      # biome over the repo
```

The MCP server binary after a build: `node packages/mcp/dist/index.js` (or `npm start`).
The CLI binary after a build: `node packages/cli/dist/index.js`.

### API drift check

`npm run check-coverage` (after a build) compares the published API document with the tool
catalog. It fails when an endpoint is neither covered nor excluded, and when an enum or numeric
or item-count bound on a covered operation's input differs from the tool schema. The bindings and
reviewed exemptions live in `packages/mcp/src/coverage.ts`. `--report-unaccounted` lists inputs
that have no entry yet, and `--report-exemptions` prints each exemption's current digests for
re-pinning after a review. Exit status 0 means clean, 1 means drift (including a schema form or
keyword the check cannot compare), 2 means the document could not be read (the fetch failed or
the response is not a readable document), and 3 means an internal error (a missing build, or a
tool catalog that cannot be loaded). String constraints (length, pattern, format) and limits the
document does not publish are not compared.

CI runs the check on every push and pull request, and once a day on a schedule. A scheduled run on
`main` that finds drift opens an `api-drift` issue, or comments on the open one with the same
title. A run that cannot complete (exit 2 or 3, or exit 1 with no failure listed) opens or comments
on one issue titled "API contract check cannot run", with the same label. A clean scheduled run
closes the open `api-drift` issues with a link to the run. Only a first attempt reports, so a
manual re-run does not post again. GitHub disables scheduled workflows after 60 days without
repository activity; re-enable it from the Actions tab.

## License

[MIT](./LICENSE)
