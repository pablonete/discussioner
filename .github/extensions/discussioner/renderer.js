const config = window.DISCUSSIONER_CONFIG || { draftDir: "draft" };
let currentState = null;
let mode = "raw";
let localDirty = false;

const els = {
    title: document.querySelector("#title"),
    category: document.querySelector("#category"),
    editor: document.querySelector("#editor"),
    post: document.querySelector("#post"),
    file: document.querySelector("#file"),
    status: document.querySelector("#status"),
    preview: document.querySelector("#preview"),
    meta: document.querySelector("#meta"),
    rawMode: document.querySelector("#rawMode"),
    previewMode: document.querySelector("#previewMode"),
    upload: document.querySelector("#upload"),
    prAction: document.querySelector("#prAction"),
    publish: document.querySelector("#publish"),
    publishPanel: document.querySelector("#publishPanel"),
    confirmPublish: document.querySelector("#confirmPublish"),
    cancelPublish: document.querySelector("#cancelPublish"),
};

function escapeHtml(value) {
    return String(value).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
}

function setStatus(message, isError = false) {
    els.status.textContent = message;
    els.status.classList.toggle("error", isError);
}

function setBusy(isBusy) {
    for (const button of [els.rawMode, els.previewMode, els.upload, els.prAction, els.publish, els.confirmPublish, els.cancelPublish]) {
        button.disabled = isBusy;
    }
}

function setLocalDirty(isDirty) {
    localDirty = isDirty;
    updateDirtyIndicator();
}

function updateDirtyIndicator() {
    const dirty = Boolean(localDirty || currentState?.dirty);
    els.prAction.classList.toggle("outline", !dirty);
    els.publish.classList.toggle("outline", dirty);
}

async function api(path, options = {}) {
    const response = await fetch(path, {
        ...options,
        headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    });
    const payload = await response.json();
    if (!response.ok || payload.ok === false) {
        throw new Error(payload.error || response.statusText);
    }
    return payload;
}

function payload() {
    const selected = els.category.selectedOptions[0];
    return {
        title: els.title.value,
        categoryId: els.category.value || currentState?.draft?.categoryId || "",
        categoryName: selected ? selected.textContent : currentState?.draft?.categoryName || "",
        post: els.post.value,
    };
}

function previewImageSrc(url) {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(url)) {
        return url;
    }
    return `/${config.draftDir}/${url.replace(/^\.\//, "").replace(/^draft\//, "")}`;
}

function renderPreview() {
    const rendered = escapeHtml(els.post.value)
        .replace(/^# .*(\n|$)/, "")
        .replace(/^### (.*)$/gm, "<h3>$1</h3>")
        .replace(/^## (.*)$/gm, "<h2>$1</h2>")
        .replace(
            /!\[([^\]]*)\]\(([^)]+)\)/g,
            (_match, alt, url) => `<p><img alt="${alt}" src="${escapeHtml(previewImageSrc(url.replace(/&amp;/g, "&")))}" /></p>`,
        )
        .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
        .split(/\n{2,}/)
        .map((block) => (/^<h[2-3]|^<p><img/.test(block) ? block : `<p>${block.replace(/\n/g, "<br>")}</p>`))
        .join("");
    const title = els.title.value.trim();
    els.preview.innerHTML = `${title ? `<h1>${escapeHtml(title)}</h1>` : ""}${rendered || "<p class='muted'>Nothing to preview yet.</p>"}`;
}

function setMode(nextMode) {
    mode = nextMode;
    els.editor.classList.toggle("previewing", mode === "preview");
    els.rawMode.classList.toggle("selected", mode === "raw");
    els.rawMode.classList.toggle("outline", mode !== "raw");
    els.previewMode.classList.toggle("selected", mode === "preview");
    els.previewMode.classList.toggle("outline", mode !== "preview");
    if (mode === "preview") {
        renderPreview();
    }
}

function renderState(state) {
    currentState = state;
    els.title.value = state.draft.title || "";
    els.post.value = state.draft.post || "";
    els.category.innerHTML = "";

    if (state.categories.length) {
        for (const category of state.categories) {
            const option = document.createElement("option");
            option.value = category.id;
            option.textContent = [category.emoji, category.name].filter(Boolean).join(" ");
            option.selected = category.id === state.draft.categoryId;
            els.category.append(option);
        }
    } else {
        const option = document.createElement("option");
        option.value = state.draft.categoryId || "";
        option.textContent = state.categoriesError || "No discussion categories found";
        els.category.append(option);
    }

    const pr = state.pr ? `#${state.pr.number} ${state.pr.title} (${state.pr.state})` : "No PR attached to this branch yet";
    const hasOpenPr = state.pr && state.pr.state === "OPEN";
    els.prAction.textContent = hasOpenPr ? "Commit" : "Create PR";
    updateDirtyIndicator();
    els.meta.innerHTML = [
        `<strong>Repo:</strong> ${escapeHtml(state.repo.nameWithOwner || "")}`,
        `<strong>Branch:</strong> ${escapeHtml(state.branch || "")}`,
        `<strong>Draft path:</strong> ${escapeHtml(state.draftPath)}`,
        `<strong>PR:</strong> ${escapeHtml(pr)}`,
        state.dirty || localDirty ? "<strong>Uncommitted changes:</strong> yes" : "<strong>Uncommitted changes:</strong> no",
    ].join("<br>");
    renderPreview();
}

async function refresh(message) {
    const state = await api("/api/state");
    renderState(state);
    if (message) {
        setStatus(message);
    }
}

async function withBusy(action) {
    setBusy(true);
    try {
        await action();
    } catch (error) {
        setStatus(error.message, true);
    } finally {
        setBusy(false);
    }
}

async function fileToUpload(file) {
    const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error || new Error(`Could not read ${file.name}`));
        reader.readAsDataURL(file);
    });
    return {
        name: file.name,
        mime: file.type || "application/octet-stream",
        dataBase64: dataUrl.split(",", 2)[1] || "",
    };
}

async function uploadImages(files) {
    const imageFiles = Array.from(files || []).filter((file) => file.type?.startsWith("image/"));
    if (!imageFiles.length) {
        return;
    }
    const uploads = await Promise.all(imageFiles.map(fileToUpload));
    const result = await api("/api/upload", { method: "POST", body: JSON.stringify({ files: uploads }) });
    els.post.setRangeText(
        `\n\n${result.files.map((file) => file.markdown).join("\n\n")}\n`,
        els.post.selectionStart,
        els.post.selectionEnd,
        "end",
    );
    setLocalDirty(true);
    renderPreview();
    setStatus(`Added ${result.files.length} image(s) to draft/ and inserted markdown links. Create or update the PR to save the post body.`);
}

els.post.addEventListener("input", () => {
    setLocalDirty(true);
    if (mode === "preview") {
        renderPreview();
    }
});
els.title.addEventListener("input", () => {
    setLocalDirty(true);
    if (mode === "preview") {
        renderPreview();
    }
});
els.rawMode.addEventListener("click", () => setMode("raw"));
els.previewMode.addEventListener("click", () => setMode("preview"));
els.upload.addEventListener("click", () => els.file.click());
els.file.addEventListener("change", () =>
    withBusy(async () => {
        await uploadImages(els.file.files);
        els.file.value = "";
    }),
);
document.addEventListener("paste", (event) => {
    const files = Array.from(event.clipboardData?.items || [])
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter(Boolean);
    if (!files.length) {
        return;
    }
    event.preventDefault();
    withBusy(async () => uploadImages(files));
});
els.prAction.addEventListener("click", () =>
    withBusy(async () => {
        if (currentState?.pr?.state === "OPEN") {
            const result = await api("/api/commit", { method: "POST", body: JSON.stringify(payload()) });
            setLocalDirty(false);
            await refresh(result.committed ? "Committed and pushed draft updates." : "No draft changes to commit; branch is pushed.");
        } else {
            const result = await api("/api/create-pr", { method: "POST", body: JSON.stringify(payload()) });
            setLocalDirty(false);
            await refresh(result.message || "Draft pushed.");
        }
    }),
);
els.publish.addEventListener("click", () => {
    els.publishPanel.classList.add("open");
    setStatus("Select a category and confirm when you are ready to publish.");
});
els.cancelPublish.addEventListener("click", () => {
    els.publishPanel.classList.remove("open");
    setStatus("Publish cancelled.");
});
els.confirmPublish.addEventListener("click", () =>
    withBusy(async () => {
        const result = await api("/api/publish", { method: "POST", body: JSON.stringify(payload()) });
        setLocalDirty(false);
        els.publishPanel.classList.remove("open");
        await refresh(`Published discussion: ${result.discussion.url}${result.closedPr ? `\nClosed PR #${result.closedPr} without merging.` : ""}`);
    }),
);

refresh("Ready.").catch((error) => setStatus(error.message, true));
