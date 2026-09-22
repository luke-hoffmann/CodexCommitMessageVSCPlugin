"use strict";

const vscode = require("vscode");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const {
  applyCommit,
  buildCommitMessage,
  dedupeIdentities,
  getConfiguredGitIdentities,
  getLatestCommit,
  parseCoAuthors
} = require("./git-author");

const API_KEY_SECRET = "codexCommitMessage.openaiApiKey";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-5.2-codex";
const DEFAULT_REASONING = "medium";
const DEFAULT_MAX_DIFF_BYTES = 120000;
const DEFAULT_CODEX_TIMEOUT_MS = 45000;

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("codexCommitMessage.generate", () => generateCommitMessage(context)),
    vscode.commands.registerCommand("codexCommitMessage.setCommitAuthor", () => setCommitAuthor()),
    vscode.commands.registerCommand("codexCommitMessage.setApiKey", () => setApiKey(context)),
    vscode.commands.registerCommand("codexCommitMessage.clearApiKey", () => clearApiKey(context))
  );
}

async function setCommitAuthor() {
  try {
    const repository = await getSelectedRepository();
    const repoRoot = repository.rootUri.fsPath;
    const identity = await getVerifiedGitHubIdentity();
    const operation = await chooseCommitOperation(repository);
    if (!operation) {
      return;
    }

    const source = operation === "amend"
      ? await getLatestCommit(repoRoot)
      : await getNewCommitSource(repository, repoRoot);
    const discovered = dedupeIdentities(
      [source.author, source.committer],
      identity
    );
    const existingCoAuthors = parseCoAuthors(source.message);

    const preserve = await chooseCollaboratorPreservation(discovered);
    if (preserve === undefined) {
      return;
    }

    if (!preserve && discovered.length) {
      const discard = await vscode.window.showWarningMessage(
        `This will omit ${discovered.length} detected collaborator${discovered.length === 1 ? "" : "s"}. Existing Co-authored-by trailers will still be kept.`,
        { modal: true },
        "Continue without detected collaborators"
      );
      if (!discard) {
        return;
      }
    }

    const message = buildCommitMessage(source.message, preserve ? discovered : [], identity);
    const finalCoAuthors = dedupeIdentities([
      ...existingCoAuthors,
      ...(preserve ? discovered : [])
    ], identity);
    const apply = await showIdentityPreview(operation, identity, finalCoAuthors, message);
    if (!apply) {
      return;
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: operation === "amend" ? "Amending commit author" : "Creating commit with selected author",
        cancellable: false
      },
      () => applyCommit(repoRoot, operation, message, identity)
    );

    repository.inputBox.value = "";
    vscode.window.showInformationMessage(
      operation === "amend"
        ? "Amended the latest commit with your verified GitHub identity. Its commit hash changed."
        : "Created the commit with your verified GitHub identity."
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`Set Commit Author: ${message}`);
  }
}

async function getVerifiedGitHubIdentity() {
  const session = await vscode.authentication.getSession(
    "github",
    ["user:email"],
    { createIfNone: true }
  );
  if (!session) {
    throw new Error("GitHub sign-in is required to validate a commit email.");
  }

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${session.accessToken}`,
    "X-GitHub-Api-Version": "2022-11-28"
  };
  const [profileResponse, emailsResponse] = await Promise.all([
    fetch("https://api.github.com/user", { headers }),
    fetch("https://api.github.com/user/emails", { headers })
  ]);
  if (!profileResponse.ok || !emailsResponse.ok) {
    throw new Error("GitHub could not validate the account's profile and verified email addresses. Sign in again and ensure email access is granted.");
  }

  const profile = await profileResponse.json();
  const emails = (await emailsResponse.json()).filter((email) => email && email.verified && email.email);
  if (!emails.length) {
    throw new Error("The signed-in GitHub account has no verified email address. Verify an email on GitHub first.");
  }

  const picked = await vscode.window.showQuickPick(
    emails
      .sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)))
      .map((email) => ({
        label: email.email,
        description: email.primary ? "Primary verified GitHub email" : "Verified GitHub email",
        email: email.email
      })),
    {
      title: "Choose a verified GitHub commit email",
      placeHolder: "Only GitHub-verified addresses are available",
      ignoreFocusOut: true
    }
  );
  if (!picked) {
    throw new Error("GitHub identity selection was cancelled.");
  }

  return { name: String(profile.name || profile.login || session.account.label).trim(), email: picked.email };
}

async function chooseCommitOperation(repository) {
  const choices = [];
  if (repository.state.indexChanges.length) {
    choices.push({
      label: "$(git-commit) Create a new commit",
      description: "Use the staged changes and current Source Control message",
      operation: "new"
    });
  }
  if (repository.state.HEAD) {
    choices.push({
      label: "$(history) Amend the latest commit",
      description: "Rewrite HEAD and preserve its previous author as a co-author",
      operation: "amend"
    });
  }

  if (!choices.length) {
    throw new Error("Stage changes to create a commit, or open a repository that already has a commit to amend.");
  }

  const picked = await vscode.window.showQuickPick(choices, {
    title: "Set me as commit author",
    placeHolder: "Choose whether to create or amend a commit",
    ignoreFocusOut: true
  });
  return picked && picked.operation;
}

async function getNewCommitSource(repository, repoRoot) {
  const message = String(repository.inputBox.value || "").trim();
  if (!message) {
    throw new Error("Enter or generate a commit message before creating the commit.");
  }
  const configured = await getConfiguredGitIdentities(repoRoot);
  return { ...configured, message };
}

async function chooseCollaboratorPreservation(collaborators) {
  if (!collaborators.length) {
    return true;
  }
  const selected = await vscode.window.showQuickPick(
    [{
      label: "Preserve collaborators as co-authors",
      description: collaborators.map(formatIdentity).join(", "),
      picked: getConfiguredBoolean("preserveCollaborators", true)
    }],
    {
      title: "Collaborator attribution",
      canPickMany: true,
      placeHolder: "Checked by default; existing Co-authored-by trailers are always preserved",
      ignoreFocusOut: true
    }
  );
  return selected ? selected.length > 0 : undefined;
}

async function showIdentityPreview(operation, identity, coAuthors, message) {
  const coAuthorLines = coAuthors.length
    ? coAuthors.map((coAuthor) => `  • ${formatIdentity(coAuthor)}`).join("\n")
    : "  • None";
  const warning = operation === "amend"
    ? "\n\nWARNING: Amending rewrites the commit hash. If this commit was pushed, updating the remote may require a force push."
    : "";
  const preview = [
    operation === "amend" ? "Amend latest commit" : "Create new commit",
    "",
    `Author: ${formatIdentity(identity)}`,
    `Committer: ${formatIdentity(identity)}`,
    "Co-authors:",
    coAuthorLines,
    "",
    `Message: ${message.split(/\r?\n/, 1)[0]}`,
    warning
  ].join("\n");

  const decision = await vscode.window.showInformationMessage(
    preview,
    { modal: true },
    operation === "amend" ? "Amend commit" : "Create commit"
  );
  return Boolean(decision);
}

function formatIdentity(identity) {
  return `${identity.name} <${identity.email}>`;
}

async function generateCommitMessage(context) {
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Codex is drafting a commit message",
        cancellable: false
      },
      async (progress) => {
        progress.report({ message: "Finding the active Git repository..." });
        const repository = await getSelectedRepository();

        if (!repository.state.indexChanges.length) {
          throw new Error("Stage your changes first. This extension generates commit messages from staged changes only.");
        }

        progress.report({ message: "Collecting the staged diff..." });
        const stagedDiff = await getStagedDiff(repository);
        if (!stagedDiff.trim()) {
          throw new Error("No staged diff was available to summarize.");
        }

        progress.report({ message: "Asking Codex for a commit message..." });
        const generatedMessage = await createMessageWithCodex(context, repository, stagedDiff);
        const cleanMessage = sanitizeCommitMessage(generatedMessage);
        if (!cleanMessage) {
          throw new Error("Codex returned an empty commit message.");
        }

        progress.report({ message: "Updating the Source Control commit box..." });
        await writeCommitMessage(repository, cleanMessage);

        vscode.window.showInformationMessage("Codex filled in the Git commit message box.");
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`Codex Commit Message: ${message}`);
  }
}

async function setApiKey(context) {
  const value = await vscode.window.showInputBox({
    title: "Set OpenAI API Key",
    prompt: "Stored in VS Code secret storage. Leave blank to cancel.",
    password: true,
    ignoreFocusOut: true,
    placeHolder: "sk-..."
  });

  if (!value) {
    return;
  }

  await context.secrets.store(API_KEY_SECRET, value.trim());
  vscode.window.showInformationMessage("Saved the OpenAI API key for Codex Commit Message.");
}

async function clearApiKey(context) {
  await context.secrets.delete(API_KEY_SECRET);
  vscode.window.showInformationMessage("Removed the saved OpenAI API key.");
}

async function getSelectedRepository() {
  const gitApi = await getGitApi();
  if (!gitApi.repositories.length) {
    throw new Error("No Git repositories are open in this VS Code window.");
  }

  const selectedRepo = gitApi.repositories.find((repo) => repo.ui && repo.ui.selected);
  if (selectedRepo) {
    return selectedRepo;
  }

  const activeUri = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document
    ? vscode.window.activeTextEditor.document.uri
    : undefined;

  if (activeUri) {
    const activeRepo = gitApi.getRepository(activeUri);
    if (activeRepo) {
      return activeRepo;
    }
  }

  if (gitApi.repositories.length === 1) {
    return gitApi.repositories[0];
  }

  const picked = await vscode.window.showQuickPick(
    gitApi.repositories.map((repo) => ({
      label: path.basename(repo.rootUri.fsPath),
      description: repo.rootUri.fsPath,
      repository: repo
    })),
    {
      title: "Choose a repository for the Codex commit message",
      ignoreFocusOut: true
    }
  );

  if (!picked) {
    throw new Error("Repository selection was cancelled.");
  }

  return picked.repository;
}

async function getGitApi() {
  const gitExtension = vscode.extensions.getExtension("vscode.git");
  if (!gitExtension) {
    throw new Error("The built-in Git extension is unavailable.");
  }

  const extensionExports = gitExtension.isActive ? gitExtension.exports : await gitExtension.activate();
  if (!extensionExports || typeof extensionExports.getAPI !== "function") {
    throw new Error("The built-in Git extension API is unavailable.");
  }

  return extensionExports.getAPI(1);
}

async function getStagedDiff(repository) {
  try {
    const diff = await repository.diff(true);
    if (diff && diff.trim()) {
      return truncateByBytes(diff, getConfiguredNumber("maxDiffBytes", DEFAULT_MAX_DIFF_BYTES));
    }
  } catch (error) {
    void error;
  }

  try {
    const diff = await repository.diffIndexWithHEAD();
    return truncateByBytes(diff || "", getConfiguredNumber("maxDiffBytes", DEFAULT_MAX_DIFF_BYTES));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to read the staged diff. ${message}`);
  }
}

async function getApiKey(context) {
  const stored = await context.secrets.get(API_KEY_SECRET);
  if (stored && stored.trim()) {
    return stored.trim();
  }

  const envValue = process.env.OPENAI_API_KEY;
  return envValue && envValue.trim() ? envValue.trim() : "";
}

async function createMessageWithCodex(context, repository, stagedDiff) {
  const provider = getConfiguredString("provider", "auto");
  const prompt = buildPrompt(repository, stagedDiff);

  if (provider === "codexCli" || provider === "auto") {
    const cliResult = await tryCreateMessageWithCodexCli(repository, prompt, provider === "codexCli");
    if (cliResult) {
      return cliResult;
    }
  }

  if (provider === "codexCli") {
    throw new Error("Codex CLI generation was requested, but no usable Codex CLI session was available.");
  }

  const apiKey = await getApiKey(context);
  if (!apiKey) {
    throw new Error("No Codex CLI session was available, and no OpenAI API key was configured for fallback. Sign into the ChatGPT extension or run 'Codex: Set OpenAI API Key'.");
  }

  return createMessageWithOpenAi(repository, stagedDiff, apiKey);
}

async function createMessageWithOpenAi(repository, stagedDiff, apiKey) {
  const model = getConfiguredString("model", DEFAULT_MODEL);
  const baseUrl = getConfiguredString("baseUrl", DEFAULT_BASE_URL).replace(/\/+$/, "");
  const reasoningEffort = getConfiguredString("reasoningEffort", DEFAULT_REASONING);

  const body = {
    model,
    input: buildPrompt(repository, stagedDiff),
    reasoning: {
      effort: reasoningEffort
    },
    text: {
      verbosity: "low"
    },
    store: false
  };

  const response = await fetch(`${baseUrl}/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const failure = await safeReadJson(response);
    const apiMessage =
      failure && failure.error && failure.error.message
        ? failure.error.message
        : `HTTP ${response.status} ${response.statusText}`;
    throw new Error(`OpenAI request failed: ${apiMessage}`);
  }

  const result = await response.json();
  const text = extractOutputText(result);
  if (!text) {
    throw new Error("OpenAI returned a response without text output.");
  }

  return text;
}

async function tryCreateMessageWithCodexCli(repository, prompt, strictMode) {
  const codexExecutable = await findCodexExecutable();
  if (!codexExecutable) {
    if (strictMode) {
      throw new Error("The Codex CLI executable was not found.");
    }
    return "";
  }

  const loginStatus = await runCodexLoginStatus(codexExecutable);
  if (!loginStatus.loggedIn) {
    if (strictMode) {
      throw new Error("Codex CLI is installed but not logged in.");
    }
    return "";
  }

  return runCodexExec(codexExecutable, repository.rootUri.fsPath, prompt);
}

async function findCodexExecutable() {
  const configuredPath = getConfiguredString("codexPath", "");
  if (configuredPath) {
    return await fileExists(configuredPath) ? configuredPath : "";
  }

  const bundledPath = getBundledCodexPath();
  if (bundledPath && await fileExists(bundledPath)) {
    return bundledPath;
  }

  return "codex";
}

function getBundledCodexPath() {
  const chatGptExtension = vscode.extensions.getExtension("openai.chatgpt");
  if (!chatGptExtension) {
    return "";
  }

  const platformFolder = process.platform === "win32"
    ? "windows-x86_64"
    : process.platform === "darwin"
      ? "macos-universal"
      : "linux-x86_64";
  const executableName = process.platform === "win32" ? "codex.exe" : "codex";
  return path.join(chatGptExtension.extensionPath, "bin", platformFolder, executableName);
}

async function runCodexLoginStatus(codexExecutable) {
  try {
    const result = await runProcess(codexExecutable, ["login", "status"], {
      cwd: vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0]
        ? vscode.workspace.workspaceFolders[0].uri.fsPath
        : undefined,
      timeoutMs: 10000
    });

    const output = `${result.stdout}\n${result.stderr}`;
    return {
      loggedIn: /logged in/i.test(output)
    };
  } catch (error) {
    void error;
    return { loggedIn: false };
  }
}

async function runCodexExec(codexExecutable, repoRoot, prompt) {
  const tempFile = path.join(
    os.tmpdir(),
    `codex-commit-message-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`
  );
  const args = [
    "exec",
    "--color",
    "never",
    "--ephemeral",
    "--sandbox",
    "read-only",
    "--output-last-message",
    tempFile,
    "-"
  ];

  const codexModel = getConfiguredString("codexModel", "");
  if (codexModel) {
    args.splice(1, 0, "--model", codexModel);
  }

  try {
    await runProcess(codexExecutable, args, {
      input: prompt,
      cwd: repoRoot,
      timeoutMs: getConfiguredNumber("codexTimeoutMs", DEFAULT_CODEX_TIMEOUT_MS)
    });

    const output = await fs.readFile(tempFile, "utf8");
    return output.trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Codex CLI failed: ${message}`);
  } finally {
    try {
      await fs.unlink(tempFile);
    } catch (error) {
      void error;
    }
  }
}

function summarizeStagedFiles(repository) {
  const lines = repository.state.indexChanges.map((change) => {
    const originalPath = toRepoRelativePath(repository, change.originalUri);
    const renamedPath = change.renameUri ? toRepoRelativePath(repository, change.renameUri) : "";

    if (renamedPath && renamedPath !== originalPath) {
      return `- ${originalPath} -> ${renamedPath}`;
    }

    return `- ${originalPath}`;
  });

  return lines.join("\n");
}

function toRepoRelativePath(repository, uri) {
  if (!uri || !uri.fsPath) {
    return "unknown";
  }

  const relative = path.relative(repository.rootUri.fsPath, uri.fsPath);
  return relative || path.basename(uri.fsPath);
}

function sanitizeCommitMessage(text) {
  const normalized = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/^\s+|\s+$/g, "");

  if (!normalized) {
    return "";
  }

  const unquoted = normalized
    .replace(/^```[\w-]*\n?/g, "")
    .replace(/\n?```$/g, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .trim();

  return normalizeCommitMessage(unquoted);
}

function normalizeCommitMessage(text) {
  const lines = text
    .split("\n")
    .map((line) => line.replace(/\s+$/g, ""));

  while (lines.length && !lines[0].trim()) {
    lines.shift();
  }

  while (lines.length && !lines[lines.length - 1].trim()) {
    lines.pop();
  }

  if (!lines.length) {
    return "";
  }

  const subject = lines.shift().trim();
  const body = [];
  let previousBlank = false;

  for (const rawLine of lines) {
    const line = rawLine.trim() ? rawLine : "";
    const isBlank = !line;
    if (isBlank && previousBlank) {
      continue;
    }
    body.push(line);
    previousBlank = isBlank;
  }

  if (!body.length) {
    return subject;
  }

  if (body[0] !== "") {
    body.unshift("");
  }

  return [subject, ...body].join("\n");
}

function buildPrompt(repository, stagedDiff) {
  const includeBody = getConfiguredBoolean("includeBody", true);
  const stagedSummary = summarizeStagedFiles(repository);
  const instructions = includeBody
    ? [
        "You write excellent industry-standard Git commit messages.",
        "Use only the staged changes provided.",
        "Return a full commit message with a concise subject line, a blank line, and a descriptive body.",
        "The subject should be in imperative mood, specific, and ideally 50 to 72 characters.",
        "The body should explain what changed and why, highlight notable implementation details, and mention important user-facing or behavioral impact when present.",
        "Use short wrapped paragraphs or bullet points when that improves clarity.",
        "Do not invent changes, tests, motivations, or files that are not supported by the staged diff.",
        "Do not use markdown fences, labels, or commentary.",
        "Output only the commit message text."
      ].join(" ")
    : [
        "You write excellent Git commit messages.",
        "Use only the staged changes provided.",
        "Return exactly one concise subject line in imperative mood.",
        "Keep it under 72 characters when possible.",
        "Do not use markdown fences, quotes, prefixes, or commentary.",
        "Output only the commit message text."
      ].join(" ");

  return [
    instructions,
    "",
    `Repository: ${repository.rootUri.fsPath}`,
    "",
    "Staged files:",
    stagedSummary || "- No file summary available",
    "",
    "Commit message style requirements:",
    includeBody
      ? "- Prefer a conventional professional format: subject line, blank line, explanatory body."
      : "- Return only the subject line.",
    "- Focus on intent and impact, not just a file-by-file list.",
    "- Be precise and avoid generic summaries like 'update code' or 'fix stuff'.",
    "",
    "Unified staged diff:",
    stagedDiff
  ].join("\n");
}

async function writeCommitMessage(repository, message) {
  const overwrite = getConfiguredBoolean("overwriteExisting", false);
  const currentValue = String(repository.inputBox.value || "").trim();

  if (currentValue && !overwrite) {
    const decision = await vscode.window.showWarningMessage(
      "The commit message box already contains text.",
      { modal: true },
      "Replace"
    );

    if (decision !== "Replace") {
      throw new Error("Commit message update was cancelled.");
    }
  }

  repository.inputBox.value = message;
}

async function safeReadJson(response) {
  try {
    return await response.json();
  } catch (error) {
    void error;
    return null;
  }
}

function extractOutputText(result) {
  if (!result) {
    return "";
  }

  if (typeof result.output_text === "string" && result.output_text.trim()) {
    return result.output_text.trim();
  }

  if (!Array.isArray(result.output)) {
    return "";
  }

  const segments = [];
  for (const item of result.output) {
    if (!item || item.type !== "message" || !Array.isArray(item.content)) {
      continue;
    }

    for (const content of item.content) {
      if (content && typeof content.text === "string") {
        segments.push(content.text);
      }
    }
  }

  return segments.join("\n").trim();
}

function truncateByBytes(text, maxBytes) {
  if (!text) {
    return "";
  }

  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }

  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) {
    end = Math.max(0, Math.floor(end * 0.9));
  }

  return `${text.slice(0, end)}\n\n[diff truncated for prompt size]`;
}

function getConfiguredString(key, fallback) {
  const value = vscode.workspace.getConfiguration("codexCommitMessage").get(key);
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function getConfiguredBoolean(key, fallback) {
  const value = vscode.workspace.getConfiguration("codexCommitMessage").get(key);
  return typeof value === "boolean" ? value : fallback;
}

function getConfiguredNumber(key, fallback) {
  const value = vscode.workspace.getConfiguration("codexCommitMessage").get(key);
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function runProcess(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let finished = false;

    const timeout = setTimeout(() => {
      if (!finished) {
        child.kill();
        reject(new Error(`Timed out after ${options.timeoutMs}ms.`));
      }
    }, options.timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });

    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      finished = true;

      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      reject(new Error(stderr.trim() || stdout.trim() || `Process exited with code ${code}.`));
    });

    if (options.input) {
      child.stdin.write(options.input);
    }
    child.stdin.end();
  });
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch (error) {
    void error;
    return false;
  }
}

function deactivate() {}

module.exports = {
  activate,
  deactivate
};
