# Review a project rule in DSH Web

An unofficial example for [dsh-session-ledger 0.1.0](https://www.npmjs.com/package/dsh-session-ledger/v/0.1.0). A synthetic Atlas session mentions keeping a previous deployment image for 48 hours. You decide whether that should become a standing rule.

## Run it

Tested on macOS with Node.js 24, DSH `0.2.2-rc.5` and pnpm 10.28.0 on PATH. The installer needs access to npm. The example requires no model credentials.

```sh
git clone --depth 1 --single-branch --branch docs/session-ledger-demo https://github.com/lishibin/dsh-session-ledger.git ledger-demo
cd ledger-demo/docs/community/web-demo
node run.mjs
```

1. Open the local URL printed by DSH. Keep that URL private. Close the sign-in prompt if it appears.
2. Check that **Release checklist** is open in the **Atlas** workspace and the deployment message appears in the chat.
3. When you see the `[Atlas]` prompt in the terminal, press **Enter in the terminal**. Compare the proposed rule with the source excerpt in Web.
4. Pick **Save as long-term memory** or **Do not save**, then click **Submit**. Check the terminal for the result.

| Your choice | Expected output |
| --- | --- |
| Save as long-term memory | `[Atlas] promoted · 1 saved` followed by the active rule and its source reference |
| Do not save | `[Atlas] dismissed · 0 saved` |

Stop with **Ctrl+C**. Each run installs the published package in a fresh temporary `DSH_HOME`, then removes that directory on normal shutdown. Run the demo again for the other choice. Use only the example data in this temporary profile.

![The synthetic deployment message in the Release checklist chat](./atlas-message.png)

![The Web approval card with the proposal, original event and both choices](./atlas-review.png)

## How the caller works

[atlas.mjs](./atlas.mjs) is a small Host plugin that supplies the example message and proposed wording. It creates a session, attaches it to the workspace, searches with `ctx.sessionLedger.searchEvidence` and passes the matching event to `createCandidate`. It then calls `ctx.sessionLedgerConfirmation.request` with the live agent. DSH renders the question. The ledger rechecks the event on approval and stores the memory and its source references in the `session_ledger` domain. The demo checks the result with `listMemories`.

The Web profile tested here ships with SQLite full-text search disabled. [run.mjs](./run.mjs) applies the following patch to enable it for this demo only.

```yaml
- id: session-query-sqlite
  config:
    path: ':memory:'
    openAt: first-search
```

The in-memory index lasts for this process. In your own integration, use the canonical session working directory as the ledger's `workspaceId` and pass the live agent whose Web session should receive the question. Installing the ledger alone registers Host services. Your caller controls when to propose a memory and how to use saved records.
