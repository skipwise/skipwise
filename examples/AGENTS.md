## CI with Skipwise

- While you work, end every commit message with a `Skipwise-Run:` line
  naming the checks from `.skipwise.json` the whole pull request still needs
  on its quick run (only the latest commit's line counts). Leave out any
  check you already ran locally on what you changed; CI doesn't need to
  repeat it. Separate names with commas or spaces, and use only names from
  `.skipwise.json`: any other name is ignored with a warning. For example:

  ```text
  fix the retry delay in the upload handler

  Skipwise-Run: test,lint
  ```

- To pick a setting the repo allows under `vars` in `.skipwise.json`, add
  `key=value` to the line (`Skipwise-Run: test runner=big`); a key or value
  it doesn't allow is ignored with a warning.

- When your last commit should be the final one, add `+full` to its line
  (`Skipwise-Run: test,lint +full`): if that quick run passes, Skipwise
  starts the full run on the same commit by itself, with no extra push.
  Otherwise, when you are done, push one commit without the line (an empty
  commit is fine: `git commit --allow-empty -m "run every check"`). Every
  check then runs on the final commit, and the `gate` check must be green
  before merging. After a quick run the gate stays red.

- Wait for the `gate` check; its result is the answer, and its text names
  what failed. A run marked cancelled after a failure was stopped early by
  Skipwise, not by a person.
