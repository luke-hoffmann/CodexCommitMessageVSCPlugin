# Codex Commit Message

Generate Git commit messages from staged changes and insert them directly into the VS Code Source Control input box.

## Why this exists

Writing good commit messages takes context switching. This extension keeps you in flow by turning your staged diff into a draft commit message with a single click.

## Features

- Adds a Codex action to the Source Control title bar for Git repositories
- Reads staged changes from the selected repository only
- Prefers the local Codex CLI exposed by the ChatGPT VS Code extension
- Falls back to the OpenAI Responses API when CLI access is unavailable and an API key is configured
- Inserts the generated message into the Git commit input box
- Optionally generates a multi-line body
- Adds an adjacent **Set Me as Commit Author** action that creates a new commit or amends `HEAD`
- Uses a GitHub-verified email for the real Git author and committer metadata
- Preserves the previous Git identity and existing `Co-authored-by` trailers without duplicates

## Requirements

- VS Code `1.90.0` or newer
- Git enabled in VS Code
- The `openai.chatgpt` extension installed
- One of these generation paths:
  - ChatGPT extension with Codex CLI access
  - OpenAI API key configured for fallback mode

## Install for development

```powershell
code .
```

Then:

1. Press `F5` to start an Extension Development Host.
2. Sign in to the ChatGPT extension in the development host if you want local Codex CLI support.
3. Stage some changes in a Git repository.
4. Open Source Control.
5. Click `Generate Commit Message with Codex`.
6. Click `Set Me as Commit Author`, choose a verified GitHub email, and preview the author, committer, and co-authors before applying.

The author action signs in through VS Code's GitHub authentication provider and requests access to the account's email addresses. Only addresses that GitHub reports as verified can be selected. When amending, the previous primary author is moved to a `Co-authored-by` trailer. Amending rewrites the commit hash and a commit that was already pushed may require a force push.

## Package the extension

```powershell
npm.cmd run package
```

This creates a `.vsix` package in the project root.

## Configuration

| Setting | Default | Description |
| --- | --- | --- |
| `codexCommitMessage.provider` | `auto` | Prefers local Codex CLI, then falls back to OpenAI API |
| `codexCommitMessage.codexPath` | `""` | Optional explicit path to the Codex CLI executable |
| `codexCommitMessage.codexModel` | `""` | Optional Codex CLI model override |
| `codexCommitMessage.codexTimeoutMs` | `45000` | Timeout for Codex CLI generation |
| `codexCommitMessage.model` | `gpt-5.2-codex` | Model for direct OpenAI fallback |
| `codexCommitMessage.baseUrl` | `https://api.openai.com/v1` | Base URL for direct OpenAI fallback |
| `codexCommitMessage.reasoningEffort` | `low` | Reasoning effort for direct API requests |
| `codexCommitMessage.includeBody` | `false` | Include a commit body as well as a subject |
| `codexCommitMessage.overwriteExisting` | `false` | Replace existing commit box text without prompting |
| `codexCommitMessage.maxDiffBytes` | `120000` | Maximum diff payload size sent to the model |
| `codexCommitMessage.preserveCollaborators` | `true` | Preselect the collaborator-preservation checkbox |

## Notes

- The extension uses staged changes only.
- If the commit box already contains text, the extension prompts before replacing it unless overwrite is enabled.
- The dependency on `openai.chatgpt` helps VS Code install the companion extension automatically when needed.

## Repository setup

The GitHub URLs in [package.json](./package.json) are prefilled for `luke-hoffmann/CodexCommitMessageVSCPlugin`. Update them if you publish under a different org or repository name.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md) for the workflow.

## Attribution

This plugin was vibe coded through ChatGPT.

## License

This project is licensed under the MIT License. See [LICENSE](./LICENSE).
