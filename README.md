# discussioner
An extension to write GitHub discussion posts

![Discussioner in Copilot App](doc/screenshots/discussioner-in-copilot-app.png)

## Install

In Copilot App, prompt: `install https://github.com/pablonete/discussioner as a extension`

## Plan

Build a Copilot app canvas extension that runs inside a repository session and helps draft a GitHub Discussion post through a review PR workflow.

1. Provide a markdown editor canvas for `draft/post.md`.
2. Let users attach images; store them in the same `draft/` folder and insert relative markdown references into the post.
3. Add a "Create draft PR" action that commits `draft/post.md` and assets on the current Copilot session branch, opens a draft PR titled/tagged `DO-NOT-MERGE`, and keeps the PR attached to the current Copilot session as the feedback vehicle.
4. Add a "Commit update" action that saves current canvas content and commits/pushes updates to the existing review PR.
5. Add a "Publish discussion" action that publishes the final markdown to the repository discussion, then closes the draft PR without merging it.
6. Surface clear status and errors in the canvas so the user can iterate from PR comments back into the draft.
