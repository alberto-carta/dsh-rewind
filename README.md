# dsh-rewind

Restart a conversation from an earlier message.

## What it does

Every top-level turn records a checkpoint of the session working directory's
git work tree before any tool runs. The checkpoint is a commit built through a
scratch index and anchored under `refs/dsh-rewind/<session>/<turn>`; the
repository's own index, work tree, branches and tags are never modified.

Each user message in the conversation gains an **Edit this message** action.
Editing it and pressing **Continue from here** asks for confirmation, listing
the files that changed after that point. On confirmation the plugin:

1. reverts those paths to the checkpoint (added files are removed, modified and
   deleted files are restored),
2. forks the conversation at the event immediately before that turn,
3. opens the new branch and sends the edited text as its prompt.

The original conversation is left intact and stays in the sidebar, including
everything that came after the edited message. The new branch continues from
the edit point.

## Limits

- **Git only.** The session working directory must be inside a git repository.
  A workspace that merely contains repositories produces no checkpoints.
- **No retroactive checkpoints.** Turns that ran before this plugin was
  installed have no checkpoint. Editing such a message still branches the
  conversation, but the confirmation reports that file history is unavailable
  and nothing is reverted.
- **Turn granularity.** The revert target is the start of the turn that carried
  the message, so two messages admitted into the same turn share one boundary.
- **First message.** There is no event to fork before, so the first message of
  a conversation cannot be restarted this way.
- Checkpoint refs accumulate for the life of the repository. Remove them with
  `git for-each-ref --format='%(refname)' refs/dsh-rewind | xargs -r git update-ref -d`.

## Disable

Plugins → `@local/dsh-rewind` → disable, or remove the row from the profile's
`cordis.patch.yml`.
