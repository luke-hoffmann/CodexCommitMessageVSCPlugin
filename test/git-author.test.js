"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");
const {
  applyCommit,
  buildCommitMessage,
  dedupeIdentities,
  gitIdentityEnvironment,
  normalizeIdentity,
  parseCoAuthors
} = require("../git-author");

const owner = { name: "Verified Owner", email: "owner@example.com" };
const collaborator = { name: "Main Collaborator", email: "collab@example.com" };

function git(repo, args, options = {}) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, ...(options.env || {}) },
    input: options.input
  }).trim();
}

function makeRepository() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "codex-author-test-"));
  git(repo, ["init"]);
  git(repo, ["config", "user.name", collaborator.name]);
  git(repo, ["config", "user.email", collaborator.email]);
  return repo;
}

function stageFile(repo, name, contents) {
  fs.writeFileSync(path.join(repo, name), contents);
  git(repo, ["add", name]);
}

function commitDetails(repo) {
  const output = git(repo, ["show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce%x00%B", "HEAD"]);
  const [authorName, authorEmail, committerName, committerEmail, ...message] = output.split("\0");
  return {
    author: { name: authorName, email: authorEmail },
    committer: { name: committerName, email: committerEmail },
    message: message.join("\0").trim()
  };
}

test("new commits use real author metadata and retain unique co-authors", async (t) => {
  const repo = makeRepository();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  stageFile(repo, "new.txt", "new\n");

  const message = buildCommitMessage(
    "Add new file\n\nCo-authored-by: Existing Person <existing@example.com>",
    [collaborator, collaborator, { name: "Existing Person", email: "EXISTING@example.com" }],
    owner
  );
  await applyCommit(repo, "new", message, owner);

  const details = commitDetails(repo);
  assert.deepEqual(details.author, owner);
  assert.deepEqual(details.committer, owner);
  assert.deepEqual(parseCoAuthors(details.message), [
    { name: "Existing Person", email: "existing@example.com" },
    collaborator
  ]);
});

test("amending changes the hash and moves the prior author to co-authors", async (t) => {
  const repo = makeRepository();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  stageFile(repo, "first.txt", "first\n");
  git(repo, ["commit", "-m", "Initial work"]);
  const oldHash = git(repo, ["rev-parse", "HEAD"]);
  const prior = commitDetails(repo);

  const message = buildCommitMessage(prior.message, [prior.author], owner);
  await applyCommit(repo, "amend", message, owner);

  const details = commitDetails(repo);
  assert.notEqual(git(repo, ["rev-parse", "HEAD"]), oldHash);
  assert.deepEqual(details.author, owner);
  assert.deepEqual(details.committer, owner);
  assert.deepEqual(parseCoAuthors(details.message), [collaborator]);
});

test("existing co-author trailers are preserved and duplicates are removed", () => {
  const message = buildCommitMessage(
    [
      "Keep attribution",
      "",
      "Co-authored-by: One Person <one@example.com>",
      "Co-authored-by: Duplicate Name <ONE@example.com>"
    ].join("\n"),
    [{ name: "One Person", email: "one@example.com" }],
    owner
  );

  assert.deepEqual(parseCoAuthors(message), [{ name: "One Person", email: "one@example.com" }]);
  assert.equal((message.match(/Co-authored-by:/g) || []).length, 1);
});

test("duplicate collaborators and the selected primary identity are excluded", () => {
  assert.deepEqual(
    dedupeIdentities([collaborator, collaborator, owner, { ...collaborator, email: "COLLAB@example.com" }], owner),
    [collaborator]
  );
});

test("missing and invalid author identities are rejected", () => {
  assert.equal(normalizeIdentity({ name: "", email: owner.email }), null);
  assert.equal(normalizeIdentity({ name: owner.name, email: "not-an-email" }), null);
  assert.throws(
    () => buildCommitMessage("", [collaborator], owner),
    /commit message is required/i
  );
  assert.throws(
    () => gitIdentityEnvironment({ name: "Broken", email: "invalid" }),
    /valid author name and email/i
  );
});
