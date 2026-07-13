export function renderHtml(instanceId) {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Discussioner</title>
  <link rel="stylesheet" href="/renderer.css" />
</head>
<body>
  <header>
    <div class="subtitle muted"><strong>Discussioner</strong> drafts a GitHub discussion, reviews it through a PR, then publishes it.</div>
    <div class="toolbar" aria-label="Discussion actions">
      <div class="mode-toggle" role="group" aria-label="Editor mode">
        <button id="rawMode" class="compact selected" type="button">Raw</button>
        <button id="previewMode" class="compact outline" type="button">Preview</button>
      </div>
      <button id="upload" class="outline compact" type="button" title="Add picture or paste an image">Pic</button>
      <button id="prAction" class="outline compact" type="button">Create PR</button>
      <button id="publish" class="compact" type="button">Publish</button>
    </div>
  </header>
  <main>
    <section>
      <div class="row">
        <div>
          <input id="title" placeholder="Discussion title" />
        </div>
      </div>
      <div id="editor" class="editor">
        <textarea id="post" spellcheck="true" placeholder="Write your post here."></textarea>
        <div id="preview" class="preview panel"></div>
      </div>
      <div id="publishPanel" class="publish-panel panel">
        <label for="category">Discussion category</label>
        <select id="category"></select>
        <div id="meta" class="meta muted"></div>
        <div class="actions">
          <button id="confirmPublish">Confirm publish</button>
          <button id="cancelPublish" class="outline" type="button">Cancel</button>
        </div>
      </div>
      <input id="file" type="file" accept="image/*" multiple hidden />
      <div id="status" class="status">Loading draft...</div>
    </section>
  </main>
  <script>
    window.DISCUSSIONER_CONFIG = {
      instanceId: ${JSON.stringify(instanceId)},
      draftDir: "draft"
    };
  </script>
  <script src="/renderer.js" defer></script>
</body>
</html>`;
}
