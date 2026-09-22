"use strict";

const { spawn } = require("child_process");

function normalizeIdentity(identity) {
  if (!identity) {
    return null;
  }

  const name = String(identity.name || "").trim();
  const email = String(identity.email || "").trim();
  if (!name || !email || !isValidEmail(email)) {
    return null;
  }

  return { name, email };
}

function isValidEmail(email) {
  return /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(String(email || "").trim());
}

function identityKey(identity) {
  return identity.email.toLowerCase();
}

function dedupeIdentities(identities, excludedIdentity) {
  const excluded = normalizeIdentity(excludedIdentity);
  const excludedKey = excluded ? identityKey(excluded) : "";
  const seen = new Set();
  const result = [];

  for (const candidate of identities || []) {
    const identity = normalizeIdentity(candidate);
    if (!identity) {
      continue;
    }

    const key = identityKey(identity);
    if (key === excludedKey || seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(identity);
  }

  return result;
}

function parseCoAuthors(message) {
  const identities = [];
  const trailerPattern = /^Co-authored-by:\s*(.+?)\s*<([^<>\s]+)>\s*$/gim;
  let match;
  while ((match = trailerPattern.exec(String(message || ""))) !== null) {
    identities.push({ name: match[1].trim(), email: match[2].trim() });
  }
  return dedupeIdentities(identities);
}

function removeCoAuthorTrailers(message) {
  const lines = String(message || "").replace(/\r\n/g, "\n").split("\n");
  const kept = lines.filter((line) => !/^Co-authored-by:\s*.+?\s*<[^<>\s]+>\s*$/i.test(line));
  while (kept.length && !kept[kept.length - 1].trim()) {
    kept.pop();
  }
  return kept.join("\n").trim();
}

function buildCommitMessage(message, collaborators, primaryIdentity) {
  const existing = parseCoAuthors(message);
  const coAuthors = dedupeIdentities([...existing, ...(collaborators || [])], primaryIdentity);
  const body = removeCoAuthorTrailers(message);
  if (!body) {
    throw new Error("A commit message is required.");
  }
  if (!coAuthors.length) {
    return body;
  }

  const trailers = coAuthors.map(({ name, email }) => `Co-authored-by: ${name} <${email}>`);
  return `${body}\n\n${trailers.join("\n")}`;
}

function parseGitIdent(value) {
  const match = String(value || "").match(/^\s*(.+?)\s+<([^<>\s]+)>/);
  return match ? normalizeIdentity({ name: match[1], email: match[2] }) : null;
}

function parseLatestCommit(value) {
  const parts = String(value || "").split("\0");
  if (parts.length < 5) {
    throw new Error("Unable to read the latest commit metadata.");
  }
  return {
    author: normalizeIdentity({ name: parts[0], email: parts[1] }),
    committer: normalizeIdentity({ name: parts[2], email: parts[3] }),
    message: parts.slice(4).join("\0").trim()
  };
}

function gitIdentityEnvironment(identity, baseEnvironment = process.env) {
  const normalized = normalizeIdentity(identity);
  if (!normalized) {
    throw new Error("A valid author name and email are required.");
  }
  return {
    ...baseEnvironment,
    GIT_AUTHOR_NAME: normalized.name,
    GIT_AUTHOR_EMAIL: normalized.email,
    GIT_COMMITTER_NAME: normalized.name,
    GIT_COMMITTER_EMAIL: normalized.email
  };
}

async function getConfiguredGitIdentities(repoRoot) {
  const [author, committer] = await Promise.allSettled([
    runGit(repoRoot, ["var", "GIT_AUTHOR_IDENT"]),
    runGit(repoRoot, ["var", "GIT_COMMITTER_IDENT"])
  ]);
  return {
    author: author.status === "fulfilled" ? parseGitIdent(author.value.stdout) : null,
    committer: committer.status === "fulfilled" ? parseGitIdent(committer.value.stdout) : null
  };
}

async function getLatestCommit(repoRoot) {
  const result = await runGit(repoRoot, [
    "show",
    "-s",
    "--format=%an%x00%ae%x00%cn%x00%ce%x00%B",
    "HEAD"
  ]);
  return parseLatestCommit(result.stdout);
}

async function applyCommit(repoRoot, operation, message, identity) {
  const args = operation === "amend"
    ? ["commit", "--amend", "--reset-author", "--file", "-"]
    : ["commit", "--file", "-"];
  return runGit(repoRoot, args, {
    input: message,
    env: gitIdentityEnvironment(identity)
  });
}

function runGit(repoRoot, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: repoRoot,
      env: options.env || process.env,
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || `Git exited with code ${code}.`));
      }
    });

    if (options.input !== undefined) {
      child.stdin.write(options.input);
    }
    child.stdin.end();
  });
}

module.exports = {
  applyCommit,
  buildCommitMessage,
  dedupeIdentities,
  getConfiguredGitIdentities,
  getLatestCommit,
  gitIdentityEnvironment,
  isValidEmail,
  normalizeIdentity,
  parseCoAuthors,
  parseGitIdent,
  parseLatestCommit,
  runGit
};
