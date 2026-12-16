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

- When you are done, push one commit without the line (an empty commit is
  fine: `git commit --allow-empty -m "run every check"`). Every check then
  runs on the final commit, and the `gate` check must be green before
  merging. After a quick run the gate stays red.
