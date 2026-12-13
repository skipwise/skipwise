## CI with Skipwise

- Open your pull request as a **draft** while you work. Draft runs are quick:
  only the checks your change needs run.
- End your latest commit message with a `Skipwise-Run:` line naming every
  check from `.skipwise.json` the whole pull request needs on its quick run
  (only the latest commit's line counts), for example:

  ```text
  fix the retry delay in the upload handler

  Skipwise-Run: test,lint
  ```

- Mark the pull request ready when you are done. Every check then runs on
  the final commit, and the `gate` check must be green before merging.
